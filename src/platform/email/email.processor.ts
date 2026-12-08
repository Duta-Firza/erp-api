import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { maskText } from '../../monitoring/scrub-text';
import {
  EMAIL_QUEUE,
  EmailJob,
  type EmailJobData,
  type EmailJobResult,
  emailJobDataSchema,
  type FailedEmailJobData,
} from './email.queue';
import { EmailBranding, LOGO_CID } from './email-branding';
import { EmailDataError, renderEmail } from './email-renderer';
import { MailTransport } from './mail-transport';

type EmailJobRecord = Job<EmailJobData | FailedEmailJobData, EmailJobResult>;

/**
 * Renders and sends queued emails (PLT-03). An SMTP failure is retried with exponential backoff.
 * Before a job fails for good, its data is replaced by the template name and the recipient, so the
 * kept failed job holds no token and no body. Logs never carry the body or the template data.
 */
@Processor(EMAIL_QUEUE, { concurrency: 4 })
export class EmailProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(EmailProcessor.name);

  constructor(
    private readonly branding: EmailBranding,
    private readonly transport: MailTransport,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {
    super();
  }

  async process(job: EmailJobRecord): Promise<EmailJobResult> {
    try {
      if (job.name !== EmailJob.Send) {
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${EMAIL_QUEUE}"`);
      }
      const parsed = emailJobDataSchema.safeParse(job.data);
      if (!parsed.success) {
        throw new UnrecoverableError('The email job data is invalid');
      }
      const message = parsed.data;
      const brand = await this.branding.current();
      const rendered = renderEmail(message.template, message.data, {
        locale: message.locale,
        appOrigin: this.env.APP_ORIGIN,
        groupName: brand.groupName,
        logoCid: brand.logo === null ? null : LOGO_CID,
      });
      const info = await this.transport.send({
        to: message.to,
        ...rendered,
        ...(brand.logo === null
          ? {}
          : {
              attachments: [
                {
                  filename: `logo.${brand.logo.contentType.split('/')[1] ?? 'png'}`,
                  content: brand.logo.content,
                  contentType: brand.logo.contentType,
                  cid: LOGO_CID,
                },
              ],
            }),
      });
      this.logger.log(
        `Sent ${message.template} (job ${job.id ?? '?'}${
          message.companyId === null ? '' : `, company ${message.companyId}`
        })`,
      );
      return { messageId: info.messageId };
    } catch (error) {
      const unrecoverable = error instanceof UnrecoverableError || error instanceof EmailDataError;
      if (unrecoverable || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await this.keepOnlyEnvelope(job, error);
      }
      throw unrecoverable && !(error instanceof UnrecoverableError)
        ? new UnrecoverableError(errorMessage(error))
        : error;
    }
  }

  /** The last attempt failed: keep the template name and the recipient, drop the data. */
  private async keepOnlyEnvelope(job: EmailJobRecord, error: unknown): Promise<void> {
    const template = typeof job.data.template === 'string' ? job.data.template : 'unknown';
    const to = typeof job.data.to === 'string' ? job.data.to : 'unknown';
    const kept: FailedEmailJobData = { template, to };
    await job.updateData(kept);
    // Never the address in the log (OPS-04): the failed job keeps it for 7 days.
    this.logger.error(
      `Email ${template} failed for good (job ${job.id ?? '?'}, attempt ${
        job.attemptsMade + 1
      }): ${maskText(errorMessage(error))}`,
    );
  }

  @OnWorkerEvent('failed')
  onFailed(job: EmailJobRecord | undefined, error: Error): void {
    this.logger.warn(`Email job ${job?.id ?? '?'} failed: ${maskText(error.message)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

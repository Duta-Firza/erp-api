import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { PasswordResetIssuer } from '../accounts/password-reset-issuer';
import { SessionsService } from '../sessions/sessions.service';
import {
  IAM_QUEUE,
  IamJob,
  type PasswordResetRequestData,
  type PasswordResetRequestResult,
  type PurgeSessionsResult,
} from './iam.queue';

type IamJobRecord = Job<Partial<PasswordResetRequestData>>;

@Processor(IAM_QUEUE)
export class IamProcessor extends WorkerHost {
  private readonly logger = new Logger(IamProcessor.name);

  constructor(
    private readonly sessions: SessionsService,
    private readonly passwordResets: PasswordResetIssuer,
  ) {
    super();
  }

  async process(job: IamJobRecord): Promise<PurgeSessionsResult | PasswordResetRequestResult> {
    switch (job.name) {
      case IamJob.PurgeSessions: {
        const deleted = await runWithContext(systemContext(job.name), () =>
          this.sessions.purgeExpired(),
        );
        this.logger.log(`Purged ${deleted} ended sessions`);
        return { deleted };
      }
      case IamJob.RequestPasswordReset:
        return this.requestPasswordReset(job);
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${IAM_QUEUE}"`);
    }
  }

  private async requestPasswordReset(job: IamJobRecord): Promise<PasswordResetRequestResult> {
    try {
      const { email, ip, requestId, userAgent } = job.data;
      if (typeof email !== 'string') {
        throw new UnrecoverableError('The password reset job has no email');
      }
      const outcome = await this.passwordResets.process({
        email,
        ip: ip ?? null,
        requestId: requestId ?? null,
        userAgent: userAgent ?? null,
      });
      return { outcome };
    } catch (error) {
      // The last attempt failed: keep the request ID only, never the typed email address.
      if (error instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await job.updateData({ requestId: job.data.requestId ?? null });
      }
      throw error;
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Locale } from '../../db/schema';
import {
  EMAIL_JOB_OPTIONS,
  EMAIL_QUEUE,
  EmailJob,
  type EmailJobData,
  type EmailJobResult,
} from './email.queue';
import { parseEmailData } from './email-renderer';
import type { EmailTemplateData, EmailTemplateName } from './templates';

export interface EmailMessage<TName extends EmailTemplateName> {
  readonly template: TName;
  readonly to: string;
  /** The recipient's locale: `id` or `en`. */
  readonly locale: Locale;
  readonly data: EmailTemplateData<TName>;
  /** The company the email is about, if any. */
  readonly companyId?: string | null | undefined;
}

/** Enqueuing gave up: Redis did not answer in time. Callers answer 503 or retry later. */
export class EmailQueueUnavailableError extends Error {
  override readonly name = 'EmailQueueUnavailableError';
}

/** How long `send()` waits for Redis before giving up, so a request never hangs on an outage. */
const ENQUEUE_TIMEOUT_MS = 5_000;

/**
 * Sends transactional emails (PLT-03) by adding a job to the BullMQ `email` queue. The worker
 * renders and sends it, retrying SMTP failures, so callers never wait for SMTP. Enqueue after the
 * transaction that triggered the email has committed.
 */
@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);
  private healthy = true;

  constructor(
    @InjectQueue(EMAIL_QUEUE) private readonly queue: Queue<EmailJobData, EmailJobResult>,
  ) {}

  onModuleInit(): void {
    // Without a listener BullMQ prints every reconnect error. Log once per outage instead.
    this.queue.on('error', (error: Error) => {
      if (this.healthy) {
        this.logger.warn(`Email queue connection error: ${error.message}`);
      }
      this.healthy = false;
    });
  }

  /**
   * Adds the email to the queue and returns the job ID. The data is checked against the template
   * first. `attempts` overrides the retry policy (`email:test` sends once).
   */
  async send<TName extends EmailTemplateName>(
    message: EmailMessage<TName>,
    options: { attempts?: number } = {},
  ): Promise<string> {
    const data = parseEmailData(message.template, message.data);
    const job = await withTimeout(
      this.queue.add(
        EmailJob.Send,
        {
          template: message.template,
          to: message.to,
          locale: message.locale,
          data,
          companyId: message.companyId ?? null,
        },
        { ...EMAIL_JOB_OPTIONS, ...(options.attempts === undefined ? {} : options) },
      ),
      ENQUEUE_TIMEOUT_MS,
    );
    this.healthy = true;
    return job.id ?? '';
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new EmailQueueUnavailableError('The email queue did not answer in time')),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

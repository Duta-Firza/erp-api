import type { INestApplicationContext } from '@nestjs/common';
import { QueueEvents } from 'bullmq';
import { z } from 'zod';
import type { AppEnv } from '../../config/env';
import { QUEUE_PREFIX } from '../../jobs/queue-root.module';
import { GroupSettingsService } from '../../org/group-settings/group-settings.service';
import { EMAIL_QUEUE } from '../../platform/email/email.queue';
import { EmailService } from '../../platform/email/email.service';
import { redisOptionsFromUrl } from '../../redis/redis-options';
import { CliError, type CliIo } from '../cli-io';

export interface EmailTestOptions {
  readonly to: string;
  /** How long to wait for the worker. Default 30 seconds. */
  readonly waitMs?: number;
}

export type EmailTestOutcome = 'sent' | 'failed' | 'pending';

const DEFAULT_WAIT_MS = 30_000;

/**
 * `pnpm cli email:test --to <email>` (PLT-03): enqueues the `email_test` template on the `email`
 * queue, the same path as every other email, and waits for the worker to send it. It is sent once,
 * without retries, so a wrong SMTP setting shows up at once. Fails when the worker reports an error
 * or does not finish in time.
 */
export async function runEmailTest(
  app: INestApplicationContext,
  env: Pick<AppEnv, 'REDIS_URL'>,
  options: EmailTestOptions,
  io: Pick<CliIo, 'out'>,
): Promise<{ jobId: string; outcome: EmailTestOutcome }> {
  const to = z.email().safeParse(options.to.trim());
  if (!to.success) {
    throw new CliError('--to must be a valid email address.', 2);
  }
  const locale = (await app.get(GroupSettingsService).get()).defaultLocale;

  // Listen before enqueuing, so a fast worker cannot finish the job unseen.
  const events = new QueueEvents(EMAIL_QUEUE, {
    connection: { ...redisOptionsFromUrl(env.REDIS_URL), connectionName: 'erp-cli-events' },
    prefix: QUEUE_PREFIX,
  });
  const finished = new Map<string, { outcome: 'sent' } | { outcome: 'failed'; reason: string }>();
  let notify: (() => void) | undefined;
  events.on('completed', ({ jobId }) => {
    finished.set(jobId, { outcome: 'sent' });
    notify?.();
  });
  events.on('failed', ({ jobId, failedReason }) => {
    finished.set(jobId, { outcome: 'failed', reason: failedReason });
    notify?.();
  });
  try {
    await events.waitUntilReady();
    const jobId = await app
      .get(EmailService)
      .send({ template: 'email_test', to: to.data, locale, data: {} }, { attempts: 1 });
    io.out(`Queued a test email to ${to.data} (job ${jobId}).`);

    const result = await new Promise<ReturnType<typeof finished.get>>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), options.waitMs ?? DEFAULT_WAIT_MS);
      notify = () => {
        if (finished.has(jobId)) {
          clearTimeout(timer);
          resolve(finished.get(jobId));
        }
      };
      notify();
    });
    if (result === undefined) {
      throw new CliError(
        `The worker did not send job ${jobId} in time. Is it running (pnpm dev:worker)?`,
      );
    }
    if (result.outcome === 'failed') {
      throw new CliError(`The worker could not send the test email: ${result.reason}`);
    }
    io.out(`Sent: the worker delivered job ${jobId} to the SMTP server.`);
    return { jobId, outcome: 'sent' };
  } finally {
    await events.close();
  }
}

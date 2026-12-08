import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Job, Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { CliModule } from '../../src/cli/cli.module';
import { CliError } from '../../src/cli/cli-io';
import { runEmailTest } from '../../src/cli/commands/email-test.command';
import {
  EMAIL_JOB_OPTIONS,
  EMAIL_QUEUE,
  EmailJob,
  type EmailJobData,
} from '../../src/platform/email/email.queue';
import { EmailService } from '../../src/platform/email/email.service';
import { closedPort } from '../support/closed-port';
import { uniqueEmail } from '../support/db';
import { type Mailpit, startMailpit } from '../support/mailpit';
import { TEST_ENV } from '../support/test-env';
import { waitFor } from '../support/wait';
import { redisUrlWithDb, startTestWorker } from '../support/worker';

/** Own Redis databases, so other files' workers never take these jobs. */
const DELIVERING_DB = 4;
const FAILING_DB = 5;

function emailQueue(app: INestApplicationContext): Queue<EmailJobData> {
  return app.get<Queue<EmailJobData>>(getQueueToken(EMAIL_QUEUE));
}

async function jobInState(queue: Queue, id: string, state: string): Promise<Job> {
  return waitFor(
    async () => {
      // State first, then the job: a job read before its state could be stale.
      if ((await queue.getJobState(id)) !== state) {
        return undefined;
      }
      return queue.getJob(id);
    },
    { what: `job ${id} to be ${state}` },
  );
}

describe('email delivery through the worker (PLT-03)', () => {
  let mailpit: Mailpit;
  let worker: INestApplicationContext;

  beforeAll(async () => {
    mailpit = await startMailpit();
    worker = await startTestWorker(DELIVERING_DB, {
      SMTP_HOST: mailpit.host,
      SMTP_PORT: mailpit.smtpPort,
      MAIL_FROM: 'BILO by Duta Firza <no-reply@example.test>',
    });
  });

  afterAll(async () => {
    await worker?.close();
    await mailpit?.stop();
  });

  it('renders and sends a queued email in the recipient locale', async () => {
    const to = uniqueEmail('mail');
    const jobId = await worker
      .get(EmailService)
      .send({ template: 'email_test', to, locale: 'en', data: {} });

    const message = await mailpit.waitForMessage(to);
    expect(message.Subject).toBe('Test email from Duta Firza Group');
    expect(message.From).toEqual({ Name: 'BILO by Duta Firza', Address: 'no-reply@example.test' });
    expect(message.To.map((item) => item.Address)).toEqual([to]);
    expect(message.Text).toContain(`Open BILO:\n${TEST_ENV.APP_ORIGIN}/`);
    expect(message.HTML).toContain(`href="${TEST_ENV.APP_ORIGIN}/"`);

    // Completed jobs are removed: no data stays in Redis.
    await waitFor(
      async () => ((await emailQueue(worker).getJob(jobId)) === undefined ? true : undefined),
      { what: 'the completed job to be removed' },
    );
  });

  it('sends `pnpm cli email:test` through the same queue and worker', async () => {
    const cli = await NestFactory.createApplicationContext(
      CliModule.forRoot(
        {
          ...TEST_ENV,
          DATABASE_URL: inject('databaseUrl'),
          REDIS_URL: redisUrlWithDb(DELIVERING_DB),
        },
        { queues: true },
      ),
      { logger: false, abortOnError: false },
    );
    try {
      const to = uniqueEmail('cli');
      const lines: string[] = [];
      const result = await runEmailTest(
        cli,
        { REDIS_URL: redisUrlWithDb(DELIVERING_DB) },
        { to },
        { out: (line) => lines.push(line) },
      );
      expect(result.outcome).toBe('sent');
      expect(lines.at(-1)).toMatch(/^Sent: the worker delivered job/);
      expect((await mailpit.waitForMessage(to)).Subject).toBe('Email uji dari Duta Firza Group');
    } finally {
      await cli.close();
    }
  });
});

describe('email retries on SMTP failure (PLT-03)', () => {
  let worker: INestApplicationContext;
  let queue: Queue<EmailJobData>;

  beforeAll(async () => {
    worker = await startTestWorker(FAILING_DB, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: await closedPort(),
    });
    queue = emailQueue(worker);
  });

  afterAll(async () => {
    await worker?.close();
  });

  it('retries a failed send with exponential backoff, keeping the data until then', async () => {
    const to = uniqueEmail('retry');
    const jobId = await worker
      .get(EmailService)
      .send({ template: 'email_test', to, locale: 'id', data: {} });

    const job = await jobInState(queue, jobId, 'delayed');
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toMatch(/ECONNREFUSED/);
    expect(job.opts).toMatchObject({
      attempts: EMAIL_JOB_OPTIONS.attempts,
      backoff: EMAIL_JOB_OPTIONS.backoff,
    });
    // The first retry waits the backoff base (2 minutes), not a fixed short delay.
    expect(job.delay).toBe(EMAIL_JOB_OPTIONS.backoff.delay);
    expect(job.data).toEqual({
      template: 'email_test',
      to,
      locale: 'id',
      data: {},
      companyId: null,
    });

    // Run the retry now instead of in two minutes: it fails again and backs off for longer.
    await job.promote();
    const retried = await waitFor(
      async () => {
        const current = await queue.getJob(jobId);
        return current !== undefined && current.attemptsMade === 2 ? current : undefined;
      },
      { what: 'the second attempt' },
    );
    expect(retried.delay).toBe(2 * EMAIL_JOB_OPTIONS.backoff.delay);
    await retried.remove();
  });

  it('keeps only the template name, the recipient and the error after the last attempt', async () => {
    const to = uniqueEmail('failed');
    const job = await queue.add(
      EmailJob.Send,
      { template: 'email_test', to, locale: 'id', data: {}, companyId: null },
      { ...EMAIL_JOB_OPTIONS, attempts: 2, backoff: { type: 'fixed', delay: 10 } },
    );
    const failed = await jobInState(queue, job.id ?? '', 'failed');
    expect(failed.attemptsMade).toBe(2);
    expect(failed.data).toEqual({ template: 'email_test', to });
    expect(failed.failedReason).toMatch(/ECONNREFUSED/);
  });

  it('fails an invalid job at once and keeps no data', async () => {
    const job = await queue.add(
      EmailJob.Send,
      // A job written by an older or broken producer.
      { template: 'email_test', to: 'not-an-email', locale: 'id', data: {}, companyId: null },
      EMAIL_JOB_OPTIONS,
    );
    const failed = await jobInState(queue, job.id ?? '', 'failed');
    expect(failed.attemptsMade).toBe(1);
    expect(failed.data).toEqual({ template: 'email_test', to: 'not-an-email' });
  });

  it('makes `email:test` fail with the SMTP error', async () => {
    const cli = await NestFactory.createApplicationContext(
      CliModule.forRoot(
        { ...TEST_ENV, DATABASE_URL: inject('databaseUrl'), REDIS_URL: redisUrlWithDb(FAILING_DB) },
        { queues: true },
      ),
      { logger: false, abortOnError: false },
    );
    try {
      await expect(
        runEmailTest(
          cli,
          { REDIS_URL: redisUrlWithDb(FAILING_DB) },
          { to: uniqueEmail('cli') },
          { out: () => {} },
        ),
      ).rejects.toThrow(CliError);
    } finally {
      await cli.close();
    }
  });
});

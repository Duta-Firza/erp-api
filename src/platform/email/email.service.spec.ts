import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  EMAIL_ATTEMPTS,
  EMAIL_BACKOFF_DELAY_MS,
  EMAIL_JOB_OPTIONS,
  type EmailJobData,
  totalBackoffMs,
} from './email.queue';
import { EmailQueueUnavailableError, EmailService } from './email.service';
import { EmailDataError } from './email-renderer';

function fakeQueue(add: Queue['add']) {
  return { add, on: vi.fn() } as unknown as Queue<EmailJobData>;
}

describe('EmailService.send', () => {
  it('enqueues only what rendering needs, with the retry policy', async () => {
    const add = vi.fn().mockResolvedValue({ id: '42' });
    const service = new EmailService(fakeQueue(add));
    const jobId = await service.send({
      template: 'email_test',
      to: 'someone@example.test',
      locale: 'en',
      data: {},
    });
    expect(jobId).toBe('42');
    expect(add).toHaveBeenCalledWith(
      'email.send',
      {
        template: 'email_test',
        to: 'someone@example.test',
        locale: 'en',
        data: {},
        companyId: null,
      },
      EMAIL_JOB_OPTIONS,
    );
  });

  it('can send once (email:test)', async () => {
    const add = vi.fn().mockResolvedValue({ id: '1' });
    await new EmailService(fakeQueue(add)).send(
      { template: 'email_test', to: 'someone@example.test', locale: 'id', data: {} },
      { attempts: 1 },
    );
    expect(add.mock.calls[0]?.[2]).toMatchObject({ attempts: 1, removeOnComplete: true });
  });

  it('refuses data that does not fit the template before enqueuing', async () => {
    const add = vi.fn();
    const service = new EmailService(fakeQueue(add));
    await expect(
      service.send({
        template: 'email_test',
        to: 'someone@example.test',
        locale: 'id',
        // @ts-expect-error: the template takes no data
        data: { unexpected: true },
      }),
    ).rejects.toThrow(EmailDataError);
    expect(add).not.toHaveBeenCalled();
  });

  it('gives up when Redis does not answer', async () => {
    vi.useFakeTimers();
    try {
      const service = new EmailService(fakeQueue(vi.fn(() => new Promise<never>(() => {}))));
      const sending = service.send({
        template: 'email_test',
        to: 'someone@example.test',
        locale: 'id',
        data: {},
      });
      const assertion = expect(sending).rejects.toThrow(EmailQueueUnavailableError);
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('retry policy', () => {
  it('tries 5 times with exponential backoff over about 30 minutes', () => {
    expect(EMAIL_JOB_OPTIONS).toMatchObject({
      attempts: 5,
      backoff: { type: 'exponential', delay: EMAIL_BACKOFF_DELAY_MS },
      removeOnComplete: true,
    });
    expect(totalBackoffMs(EMAIL_ATTEMPTS, EMAIL_BACKOFF_DELAY_MS)).toBe(30 * 60_000);
  });
});

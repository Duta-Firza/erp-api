import { type Job, UnrecoverableError } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { isFinalAttempt, JobMonitor } from './job-monitor';
import type { JobRun, JobRuns } from './job-runs';

function fakeJob(values: Partial<Job> & { opts?: Partial<Job['opts']> }): Job {
  return {
    id: '1',
    name: 'leave.accrual.tick',
    queueName: 'leave',
    attemptsMade: 0,
    opts: {},
    ...values,
  } as unknown as Job;
}

function monitor() {
  const records: [string, JobRun][] = [];
  const runs = {
    record: vi.fn(async (id: string, run: JobRun) => {
      records.push([id, run]);
    }),
  };
  return { monitor: new JobMonitor(runs as unknown as JobRuns), records };
}

const t0 = Date.parse('2026-12-08T03:00:00.000Z');

describe('isFinalAttempt', () => {
  it('is final for an UnrecoverableError, a job out of attempts, or one moved to failed', () => {
    const error = new Error('boom');
    expect(isFinalAttempt(fakeJob({ attemptsMade: 1, opts: { attempts: 3 } }), error)).toBe(false);
    expect(isFinalAttempt(fakeJob({ attemptsMade: 3, opts: { attempts: 3 } }), error)).toBe(true);
    expect(isFinalAttempt(fakeJob({ attemptsMade: 1 }), error)).toBe(true);
    expect(
      isFinalAttempt(
        fakeJob({ attemptsMade: 1, opts: { attempts: 3 } }),
        new UnrecoverableError('x'),
      ),
    ).toBe(true);
    expect(
      isFinalAttempt(
        fakeJob({ attemptsMade: 1, opts: { attempts: 3 }, processedOn: t0, finishedOn: t0 + 5 }),
        error,
      ),
    ).toBe(true);
  });
});

describe('JobMonitor', () => {
  it('records the start of a scheduled job, then its success with the duration', () => {
    const { monitor: jobs, records } = monitor();
    const job = fakeJob({ repeatJobKey: 'leave.accrual.tick', processedOn: t0 });
    jobs.active(job);
    jobs.completed(
      fakeJob({ repeatJobKey: 'leave.accrual.tick', processedOn: t0, finishedOn: t0 + 2_000 }),
    );
    expect(records).toEqual([
      [
        'leave.accrual.tick',
        {
          startedAt: '2026-12-08T03:00:00.000Z',
          finishedAt: null,
          status: 'running',
          durationMs: null,
        },
      ],
      [
        'leave.accrual.tick',
        {
          startedAt: '2026-12-08T03:00:00.000Z',
          finishedAt: '2026-12-08T03:00:02.000Z',
          status: 'ok',
          durationMs: 2_000,
        },
      ],
    ]);
  });

  it('keeps the first start across retries and ends ok when a retry succeeds', () => {
    const { monitor: jobs, records } = monitor();
    const scheduled = { repeatJobKey: 'files.cleanup', opts: { attempts: 3 } };
    jobs.active(fakeJob({ ...scheduled, processedOn: t0 }));
    jobs.failed(fakeJob({ ...scheduled, attemptsMade: 1, processedOn: t0 }), new Error('S3 down'));
    jobs.active(fakeJob({ ...scheduled, attemptsMade: 1, processedOn: t0 + 60_000 }));
    jobs.completed(
      fakeJob({ ...scheduled, attemptsMade: 1, processedOn: t0 + 60_000, finishedOn: t0 + 61_000 }),
    );
    expect(records.map(([, run]) => run.status)).toEqual(['running', 'ok']);
    expect(records[1]?.[1]).toMatchObject({
      startedAt: '2026-12-08T03:00:00.000Z',
      durationMs: 61_000,
    });
  });

  it('records a failure only when the last attempt fails', () => {
    const { monitor: jobs, records } = monitor();
    const scheduled = { repeatJobKey: 'day.tick', opts: { attempts: 2 } };
    jobs.active(fakeJob({ ...scheduled, processedOn: t0 }));
    jobs.failed(fakeJob({ ...scheduled, attemptsMade: 1, processedOn: t0 }), new Error('first'));
    jobs.failed(
      fakeJob({ ...scheduled, attemptsMade: 2, processedOn: t0 + 10_000, finishedOn: t0 + 11_000 }),
      new Error('second'),
    );
    expect(records.map(([, run]) => run.status)).toEqual(['running', 'failed']);
  });

  it('ignores jobs that no scheduler created, and failures without a job', () => {
    const { monitor: jobs, records } = monitor();
    jobs.active(fakeJob({ processedOn: t0 }));
    jobs.completed(fakeJob({ processedOn: t0, finishedOn: t0 + 1 }));
    jobs.failed(undefined, new Error('lost'));
    expect(records).toEqual([]);
  });
});

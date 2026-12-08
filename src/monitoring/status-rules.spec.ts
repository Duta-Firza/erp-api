import { describe, expect, it } from 'vitest';
import {
  isOverdue,
  monitorSlug,
  type OverallInput,
  overallStatus,
  overdueAfterMs,
  scheduleIntervalMs,
  workerState,
} from './status-rules';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const now = new Date('2026-12-08T10:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

describe('scheduleIntervalMs', () => {
  it('reads the schedules the schedulers use', () => {
    expect(scheduleIntervalMs('*/15 * * * *')).toBe(15 * MINUTE);
    expect(scheduleIntervalMs('0 * * * *')).toBe(HOUR);
    expect(scheduleIntervalMs('0 3 * * *')).toBe(24 * HOUR);
    expect(scheduleIntervalMs('30 3 * * *')).toBe(24 * HOUR);
  });

  it('prefers every, and counts unknown patterns as daily', () => {
    expect(scheduleIntervalMs(undefined, 5 * MINUTE)).toBe(5 * MINUTE);
    expect(scheduleIntervalMs('0 0 1 * *')).toBe(24 * HOUR);
    expect(scheduleIntervalMs(null)).toBe(24 * HOUR);
  });
});

describe('isOverdue', () => {
  it('uses the spec figures: 2 hours, 30 minutes and 26 hours', () => {
    expect(overdueAfterMs(HOUR)).toBe(2 * HOUR);
    expect(overdueAfterMs(15 * MINUTE)).toBe(30 * MINUTE);
    expect(overdueAfterMs(24 * HOUR)).toBe(26 * HOUR);
  });

  it.each([
    ['hourly', HOUR, 2 * HOUR - MINUTE, false],
    ['hourly', HOUR, 2 * HOUR + MINUTE, true],
    ['15-minute', 15 * MINUTE, 29 * MINUTE, false],
    ['15-minute', 15 * MINUTE, 31 * MINUTE, true],
    ['daily', 24 * HOUR, 25 * HOUR, false],
    ['daily', 24 * HOUR, 27 * HOUR, true],
  ])('a %s job last started %d ms ago: overdue %s', (_kind, intervalMs, age, expected) => {
    expect(
      isOverdue({
        intervalMs,
        lastStartedAt: ago(age),
        workerStartedAt: ago(30 * 24 * HOUR),
        now,
      }),
    ).toBe(expected);
  });

  it('is not checked until the worker has run one full interval', () => {
    const fresh = { intervalMs: 24 * HOUR, workerStartedAt: ago(HOUR), now };
    expect(isOverdue({ ...fresh, lastStartedAt: null })).toBe(false);
    expect(isOverdue({ ...fresh, lastStartedAt: ago(3 * 24 * HOUR) })).toBe(false);
  });

  it('flags a job that never ran once the worker ran a full interval', () => {
    expect(
      isOverdue({ intervalMs: HOUR, lastStartedAt: null, workerStartedAt: ago(2 * HOUR), now }),
    ).toBe(true);
  });

  it('judges only a recorded run without any worker', () => {
    expect(isOverdue({ intervalMs: HOUR, lastStartedAt: null, workerStartedAt: null, now })).toBe(
      false,
    );
    expect(
      isOverdue({ intervalMs: HOUR, lastStartedAt: ago(3 * HOUR), workerStartedAt: null, now }),
    ).toBe(true);
  });
});

describe('monitorSlug', () => {
  it('turns scheduler IDs into Sentry slugs', () => {
    expect(monitorSlug('people.employments.close:Asia/Jakarta')).toBe(
      'people-employments-close-asia-jakarta',
    );
    expect(monitorSlug('leave.accrual.tick')).toBe('leave-accrual-tick');
    expect(monitorSlug('day.tick')).toBe('day-tick');
  });
});

describe('workerState', () => {
  it('is up within 90 seconds, late after, and down without a heartbeat', () => {
    expect(workerState(ago(90_000), now)).toBe('up');
    expect(workerState(ago(91_000), now)).toBe('late');
    expect(workerState(null, now)).toBe('down');
  });
});

describe('overallStatus', () => {
  const healthy: OverallInput = {
    database: 'up',
    redis: 'up',
    storage: 'up',
    smtp: 'up',
    worker: 'up',
    anyJobOverdue: false,
    queues: [{ oldestWaitingSeconds: 30, recentFailures: [] }],
    now,
  };

  it('is ok when everything is healthy, and ignores services that are not configured', () => {
    expect(overallStatus(healthy)).toBe('ok');
    expect(overallStatus({ ...healthy, storage: 'not_configured' })).toBe('ok');
  });

  it('is down when the database or Redis is down', () => {
    expect(overallStatus({ ...healthy, database: 'down' })).toBe('down');
    expect(overallStatus({ ...healthy, redis: 'down', worker: 'down' })).toBe('down');
  });

  it.each<[string, Partial<OverallInput>]>([
    ['storage down', { storage: 'down' }],
    ['SMTP down', { smtp: 'down' }],
    ['the worker late', { worker: 'late' }],
    ['the worker down', { worker: 'down' }],
    ['a job overdue', { anyJobOverdue: true }],
    [
      'a failure in the last 24 hours',
      {
        queues: [
          { oldestWaitingSeconds: null, recentFailures: [{ failedAt: ago(HOUR).toISOString() }] },
        ],
      },
    ],
    [
      'a job waiting for 16 minutes',
      { queues: [{ oldestWaitingSeconds: 16 * 60, recentFailures: [] }] },
    ],
  ])('is degraded with %s', (_case, change) => {
    expect(overallStatus({ ...healthy, ...change })).toBe('degraded');
  });

  it('ignores failures older than 24 hours', () => {
    expect(
      overallStatus({
        ...healthy,
        queues: [
          { oldestWaitingSeconds: 0, recentFailures: [{ failedAt: ago(25 * HOUR).toISOString() }] },
        ],
      }),
    ).toBe('ok');
  });
});

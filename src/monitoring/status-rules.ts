/** Pure rules of OPS-04 monitoring: schedule intervals, overdue jobs, the worker and overall state. */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A heartbeat at most this old means the worker is up; an older one, late. */
export const WORKER_UP_MAX_AGE_MS = 90_000;
/** A waiting job older than this degrades the overall state. */
export const WAITING_MAX_AGE_SECONDS = 15 * 60;
/** A queue failure this recent degrades the overall state. */
export const RECENT_FAILURE_MS = DAY_MS;

/**
 * How often a scheduler runs, from its crontab (`*\/15 * * * *` → 15 minutes, `0 * * * *` → an
 * hour, `0 3 * * *` → a day) or its `every` in milliseconds. Unknown patterns count as daily.
 */
export function scheduleIntervalMs(pattern: string | null | undefined, every?: number): number {
  if (every !== undefined && every > 0) {
    return every;
  }
  const fields = (pattern ?? '').trim().split(/\s+/);
  if (fields.length !== 5) {
    return DAY_MS;
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  const rest = [dayOfMonth, month, dayOfWeek].every((field) => field === '*');
  const step = /^\*\/(\d+)$/.exec(minute ?? '');
  if (step !== null && hour === '*' && rest) {
    return Number(step[1]) * MINUTE_MS;
  }
  if (/^\d+$/.test(minute ?? '') && hour === '*' && rest) {
    return HOUR_MS;
  }
  return DAY_MS;
}

/** The grace a run may be late before it counts as missed, beyond its interval. */
const OVERDUE_GRACE_MS = 2 * HOUR_MS;

/**
 * How old a scheduler's last start may be: twice its interval, but at most its interval plus two
 * hours. That is 2 hours for hourly jobs, 30 minutes for the 15-minute reminder and 26 hours for
 * daily ones, the figures of the OPS-04 spec.
 */
export function overdueAfterMs(intervalMs: number): number {
  return Math.min(2 * intervalMs, intervalMs + OVERDUE_GRACE_MS);
}

/**
 * Whether a scheduled job missed its window: its last start is older than
 * {@link overdueAfterMs}. It is not checked until the worker has run one full interval since it
 * started, so a fresh start is never overdue. Without any worker heartbeat, only a recorded run
 * can be judged.
 */
export function isOverdue(input: {
  readonly intervalMs: number;
  readonly lastStartedAt: Date | null;
  readonly workerStartedAt: Date | null;
  readonly now: Date;
}): boolean {
  const { intervalMs, lastStartedAt, workerStartedAt, now } = input;
  if (workerStartedAt !== null && now.getTime() - workerStartedAt.getTime() < intervalMs) {
    return false;
  }
  if (lastStartedAt === null) {
    return workerStartedAt !== null;
  }
  return now.getTime() - lastStartedAt.getTime() > overdueAfterMs(intervalMs);
}

/**
 * The Sentry monitor slug of a scheduler ID: lower case, with `.`, `:`, `/` and anything else
 * outside Sentry's slug alphabet replaced by `-` (`people-employments-close-asia-jakarta`).
 */
export function monitorSlug(schedulerId: string): string {
  return schedulerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

export type WorkerState = 'up' | 'late' | 'down';

/** Up when the newest heartbeat is at most 90 seconds old, late when older, down without one. */
export function workerState(newestHeartbeatAt: Date | null, now: Date): WorkerState {
  if (newestHeartbeatAt === null) {
    return 'down';
  }
  return now.getTime() - newestHeartbeatAt.getTime() <= WORKER_UP_MAX_AGE_MS ? 'up' : 'late';
}

export type CheckStatus = 'up' | 'down' | 'not_configured';
export type OverallStatus = 'ok' | 'degraded' | 'down';

export interface OverallInput {
  readonly database: CheckStatus;
  readonly redis: CheckStatus;
  readonly storage: CheckStatus;
  readonly smtp: CheckStatus;
  readonly worker: WorkerState;
  readonly anyJobOverdue: boolean;
  readonly queues: readonly {
    readonly oldestWaitingSeconds: number | null;
    readonly recentFailures: readonly { readonly failedAt: string }[];
  }[];
  readonly now: Date;
}

/**
 * Down when the database or Redis is down. Degraded when storage or SMTP is down, the worker is
 * not up, a scheduled job is overdue, a queue failed in the last 24 hours, or a job has been
 * waiting for more than 15 minutes. Otherwise ok. A service that is not configured is not a fault.
 */
export function overallStatus(input: OverallInput): OverallStatus {
  if (input.database === 'down' || input.redis === 'down') {
    return 'down';
  }
  const since = input.now.getTime() - RECENT_FAILURE_MS;
  const queueTrouble = input.queues.some(
    (queue) =>
      (queue.oldestWaitingSeconds ?? 0) > WAITING_MAX_AGE_SECONDS ||
      queue.recentFailures.some((failure) => Date.parse(failure.failedAt) >= since),
  );
  if (
    input.storage === 'down' ||
    input.smtp === 'down' ||
    input.worker !== 'up' ||
    input.anyJobOverdue ||
    queueTrouble
  ) {
    return 'degraded';
  }
  return 'ok';
}

import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Job } from 'bullmq';
import { withTimeout } from '../jobs/with-timeout';
import { type JobRun, JobRuns } from './job-runs';
import { QueueInspector } from './queue-inspector';
import {
  checkInFinished,
  checkInStarted,
  reportJobFailure,
  reportWorkerError,
  sentryEnabled,
} from './sentry';

interface Schedule {
  readonly pattern: string;
  readonly timezone: string;
}

/** A scheduler's crontab is looked up once an hour for its Sentry monitor. */
const SCHEDULE_CACHE_MS = 3600_000;

/**
 * Whether a failed attempt was the job's last: BullMQ will not retry an `UnrecoverableError`, a job
 * out of attempts, or one it moved to the failed set (`finishedOn` set by this attempt).
 */
export function isFinalAttempt(job: Job, error: Error): boolean {
  return (
    error.name === 'UnrecoverableError' ||
    job.attemptsMade >= (job.opts.attempts ?? 1) ||
    (job.finishedOn !== undefined &&
      job.processedOn !== undefined &&
      job.finishedOn >= job.processedOn)
  );
}

/**
 * Watches the jobs of every queue in the worker (OPS-04), through {@link MonitoredWorkerHost}.
 * A job created by a BullMQ job scheduler carries the scheduler's ID (`repeatJobKey`); each of its
 * runs is recorded in `erp:jobs:runs`: started on the first attempt, then `ok` or `failed` when the
 * last attempt fails. A retried attempt that later succeeds still ends `ok`. With Sentry, the same
 * moments send the monitor's check-ins (`in_progress`, `ok`, `error`), a job that fails for good is
 * reported, and worker errors are reported at most once per 5 minutes per queue.
 */
@Injectable()
export class JobMonitor {
  private readonly logger = new Logger(JobMonitor.name);
  /** The first attempt's start of each scheduled job this worker started. */
  private readonly firstStarts = new Map<string, number>();
  /** The `in_progress` check-in of each running scheduled job (its ID once sent). */
  private readonly checkIns = new Map<string, Promise<string | null>>();
  private readonly schedules = new Map<string, { schedule: Schedule | null; until: number }>();

  constructor(
    private readonly runs: JobRuns,
    @Optional() private readonly inspector?: QueueInspector,
  ) {}

  active(job: Job): void {
    const schedulerId = job.repeatJobKey;
    if (schedulerId === undefined || job.attemptsMade > 0) {
      return;
    }
    const startedAt = job.processedOn ?? Date.now();
    this.firstStarts.set(keyOf(job), startedAt);
    this.write(schedulerId, {
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      status: 'running',
      durationMs: null,
    });
    if (sentryEnabled()) {
      this.checkIns.set(keyOf(job), this.startCheckIn(schedulerId, job.queueName));
    }
  }

  completed(job: Job): void {
    this.finish(job, 'ok');
  }

  failed(job: Job | undefined, error: Error): void {
    if (job !== undefined && isFinalAttempt(job, error)) {
      reportJobFailure(job, error);
      this.finish(job, 'failed');
    }
  }

  /** A worker `error` event, such as a lost Redis connection. */
  workerError(queue: string, error: Error): void {
    reportWorkerError(queue, error);
  }

  private finish(job: Job, status: 'ok' | 'failed'): void {
    const schedulerId = job.repeatJobKey;
    if (schedulerId === undefined) {
      return;
    }
    const key = keyOf(job);
    const startedAt = this.firstStarts.get(key) ?? job.processedOn ?? Date.now();
    this.firstStarts.delete(key);
    const finishedAt = Math.max(job.finishedOn ?? Date.now(), startedAt);
    this.write(schedulerId, {
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(finishedAt).toISOString(),
      status,
      durationMs: finishedAt - startedAt,
    });
    const checkIn = this.checkIns.get(key);
    this.checkIns.delete(key);
    if (sentryEnabled()) {
      // After the `in_progress` check-in, so Sentry sees them in order. Without one (a retry on
      // another worker), a standalone `ok` or `error` check-in.
      void (checkIn ?? Promise.resolve(null)).then((checkInId) =>
        checkInFinished(
          schedulerId,
          checkInId,
          status === 'ok' ? 'ok' : 'error',
          finishedAt - startedAt,
        ),
      );
    }
  }

  private async startCheckIn(schedulerId: string, queue: string): Promise<string | null> {
    try {
      return checkInStarted(schedulerId, await this.scheduleOf(schedulerId, queue));
    } catch (error) {
      this.logger.warn(
        `Could not send the check-in of ${schedulerId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** The scheduler's crontab and timezone, for its Sentry monitor (cached for an hour). */
  private async scheduleOf(schedulerId: string, queue: string): Promise<Schedule | null> {
    const cached = this.schedules.get(schedulerId);
    if (cached !== undefined && cached.until > Date.now()) {
      return cached.schedule;
    }
    let schedule: Schedule | null = null;
    if (this.inspector !== undefined) {
      const scheduler = await withTimeout(
        this.inspector.scheduler(queue, schedulerId),
        2_000,
        () => new Error('Redis did not answer'),
      ).catch(() => undefined);
      schedule =
        scheduler?.pattern === undefined || scheduler.pattern === null
          ? null
          : { pattern: scheduler.pattern, timezone: scheduler.timezone };
    }
    this.schedules.set(schedulerId, { schedule, until: Date.now() + SCHEDULE_CACHE_MS });
    return schedule;
  }

  /**
   * Writes without waiting, so the events of one job reach Redis in the order they happened (one
   * connection, commands sent in call order). A failed write is logged; the next run writes again.
   */
  private write(schedulerId: string, run: JobRun): void {
    this.runs.record(schedulerId, run).catch((error: unknown) => {
      this.logger.warn(
        `Could not record the run of ${schedulerId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
}

function keyOf(job: Job): string {
  return `${job.queueName}:${job.id ?? ''}`;
}

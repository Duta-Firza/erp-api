import { Injectable } from '@nestjs/common';
import { DbContext } from '../../db/db-context';

/** Queue for the daily attendance computation (ATT-07). */
export const ATTENDANCE_DAYS_QUEUE = 'attendance-days';

export const AttendanceDaysJob = {
  /** One employee and attendance day. `ComputeDayJob`. */
  Compute: 'day.compute',
  /** Employees (or all) over a date range. `ComputeRangeJob`. */
  Range: 'day.range',
  /** Hourly: `{}` fans out into one `{ companyId }` run per active company. */
  Tick: 'day.tick',
} as const;

export interface ComputeDayJob {
  readonly companyId: string;
  readonly employeeId: string;
  readonly date: string;
  /** The clock event that triggered it: the job retries until the event is visible. */
  readonly eventId?: string;
}

export interface ComputeRangeJob {
  readonly companyId: string;
  /** `null`: every employee whose employment overlaps the range. */
  readonly employeeIds: readonly string[] | null;
  readonly from: string;
  /** `null`: up to today. Dates after today are never computed. */
  readonly to: string | null;
  /** Resolve the schedule again instead of keeping stored snapshots (assignment changes). */
  readonly refreshSchedule: boolean;
  /** Why, for the logs: `holiday`, `assignment`, `employment`, `start_date`, `request`. */
  readonly reason: string;
}

/** Queue for reverse geocoding (ATT-05): rate-limited across all workers. */
export const ATTENDANCE_GEOCODE_QUEUE = 'attendance-geocode';

export const GeocodeJob = {
  /** One clock event's address. `GeocodeEventJob`. */
  Fill: 'attendance.geocode',
} as const;

export interface GeocodeEventJob {
  readonly companyId: string;
  readonly eventId: string;
}

/**
 * Retries for a geocoding job (ATT-05): 5 attempts with exponential backoff from 2 minutes (2, 4, 8,
 * 16 minutes, about half an hour of retries over an hour from the first try); the daily sweep picks
 * up the rest.
 */
export const GEOCODE_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 120_000 },
} as const;

export interface DayTickJob {
  readonly companyId?: string;
}

/** Retries for the day jobs: they may run right after their trigger commits (1, 2, 4, 8 s). */
export const DAY_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1_000 },
} as const;

/** The hourly tick: at minute 0 (UTC); each company computes its employees' local today. */
export const DAY_TICK_SCHEDULE = {
  id: AttendanceDaysJob.Tick,
  repeat: { pattern: '0 * * * *', tz: 'UTC' },
} as const;

/** Where attendance jobs go. The API and the worker register the BullMQ implementation. */
export interface AttendanceJobSink {
  computeDay(job: ComputeDayJob): Promise<void>;
  computeRange(job: ComputeRangeJob): Promise<void>;
  geocode(job: GeocodeEventJob): Promise<void>;
}

/**
 * Enqueues attendance jobs once the current transaction has committed (`DbContext.afterCommit`), so a
 * job never reads before its trigger is visible. Processes without queues (the CLI) register no
 * sink: their requests are dropped, and the CLI computes what it needs itself.
 */
@Injectable()
export class AttendanceJobs {
  private sink: AttendanceJobSink | undefined;

  constructor(private readonly db: DbContext) {}

  register(sink: AttendanceJobSink): void {
    this.sink = sink;
  }

  computeDay(job: ComputeDayJob): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.computeDay(job);
    });
  }

  computeRange(job: ComputeRangeJob): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.computeRange(job);
    });
  }

  geocode(job: GeocodeEventJob): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.geocode(job);
    });
  }
}

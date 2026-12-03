import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  ANONYMIZE_SCHEDULE,
  ATTENDANCE_QUEUE,
  AttendanceJob,
  CLOCK_OUT_REMIND_SCHEDULE,
  GEOCODE_SWEEP_SCHEDULE,
} from './attendance.queue';

const RETRY_MS = 30_000;

/**
 * Registers the hourly `attendance.location.anonymize` (ATT-04) and `attendance.geocode.sweep`
 * (ATT-05) runs and the 15-minute `attendance.clockout.remind` (ATT-11) when the worker starts.
 * Upserting is idempotent; if Redis is down, it retries.
 */
@Injectable()
export class AttendanceJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AttendanceJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(ATTENDANCE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(ANONYMIZE_SCHEDULE.id, ANONYMIZE_SCHEDULE.repeat, {
        name: AttendanceJob.AnonymizeLocations,
        data: {},
      });
      await this.queue.upsertJobScheduler(
        GEOCODE_SWEEP_SCHEDULE.id,
        GEOCODE_SWEEP_SCHEDULE.repeat,
        {
          name: AttendanceJob.GeocodeSweep,
          data: {},
        },
      );
      await this.queue.upsertJobScheduler(
        CLOCK_OUT_REMIND_SCHEDULE.id,
        CLOCK_OUT_REMIND_SCHEDULE.repeat,
        { name: AttendanceJob.ClockOutRemind, data: {} },
      );
    } catch (error) {
      this.logger.error(
        `Could not schedule ${AttendanceJob.AnonymizeLocations}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

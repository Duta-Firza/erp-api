import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ATTENDANCE_DAYS_QUEUE, AttendanceDaysJob, DAY_TICK_SCHEDULE } from './attendance-jobs';

const RETRY_MS = 30_000;

/** Registers the hourly `day.tick` (ATT-07) when the worker starts. Idempotent; retries without Redis. */
@Injectable()
export class AttendanceDaysJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(AttendanceDaysJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(ATTENDANCE_DAYS_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(DAY_TICK_SCHEDULE.id, DAY_TICK_SCHEDULE.repeat, {
        name: AttendanceDaysJob.Tick,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule ${AttendanceDaysJob.Tick}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

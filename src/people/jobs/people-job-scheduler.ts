import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  CLOSE_EMPLOYMENTS_TIMEZONES,
  closeEmploymentsSchedule,
  PEOPLE_QUEUE,
  PeopleJob,
} from './people.queue';

const RETRY_MS = 30_000;

/**
 * Registers the daily `people.employments.close` runs (one per company timezone, at local
 * midnight) when the worker starts. Upserting is idempotent; if Redis is down, it retries.
 */
@Injectable()
export class PeopleJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(PeopleJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(PEOPLE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      for (const timeZone of CLOSE_EMPLOYMENTS_TIMEZONES) {
        const schedule = closeEmploymentsSchedule(timeZone);
        await this.queue.upsertJobScheduler(schedule.id, schedule.repeat, {
          name: PeopleJob.CloseEmployments,
          data: { timeZone },
        });
      }
    } catch (error) {
      this.logger.error(
        `Could not schedule ${PeopleJob.CloseEmployments}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

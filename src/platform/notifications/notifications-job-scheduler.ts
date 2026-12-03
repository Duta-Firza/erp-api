import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { NOTIFICATIONS_QUEUE, NotificationJob, PURGE_SCHEDULE } from './notification-jobs';

const RETRY_MS = 30_000;

/** Registers the daily `notifications.purge` when the worker starts (idempotent; retries). */
@Injectable()
export class NotificationsJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(NotificationsJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(NotificationJob.Purge, PURGE_SCHEDULE, {
        name: NotificationJob.Purge,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule ${NotificationJob.Purge}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

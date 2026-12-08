import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { FEEDBACK_PURGE_SCHEDULE, SYSTEM_QUEUE, SystemJob } from './system.queue';

const RETRY_MS = 30_000;

/**
 * Registers the repeatable platform jobs of the `system` queue when the worker starts: the daily
 * `platform.feedback.purge` (OPS-06). Upserting is idempotent; if Redis is down, it retries.
 */
@Injectable()
export class SystemJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SystemJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(SYSTEM_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(SystemJob.FeedbackPurge, FEEDBACK_PURGE_SCHEDULE, {
        name: SystemJob.FeedbackPurge,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule the system jobs, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

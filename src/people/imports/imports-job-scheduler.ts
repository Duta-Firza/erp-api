import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { CLEANUP_SCHEDULE, IMPORTS_QUEUE, ImportJob } from './imports.queue';

const RETRY_MS = 30_000;

/** Registers the daily `people.import.cleanup` (03:00 Jakarta time) when the worker starts. */
@Injectable()
export class ImportsJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ImportsJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(IMPORTS_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(CLEANUP_SCHEDULE.id, CLEANUP_SCHEDULE.repeat, {
        name: ImportJob.Cleanup,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule ${ImportJob.Cleanup}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

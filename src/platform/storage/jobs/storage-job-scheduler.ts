import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { CLEANUP_FILES_SCHEDULE, STORAGE_QUEUE, StorageJob } from './storage.queue';

const RETRY_MS = 30_000;

/** Registers the daily `files.cleanup` run when the worker starts (idempotent; retries). */
@Injectable()
export class StorageJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(StorageJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(STORAGE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(StorageJob.CleanupFiles, CLEANUP_FILES_SCHEDULE, {
        name: StorageJob.CleanupFiles,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule ${StorageJob.CleanupFiles}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

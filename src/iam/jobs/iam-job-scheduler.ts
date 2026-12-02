import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  EXPIRE_INVITATIONS_SCHEDULE,
  IAM_QUEUE,
  IamJob,
  PURGE_SESSIONS_SCHEDULE,
  PURGE_TOKENS_SCHEDULE,
} from './iam.queue';

const RETRY_MS = 30_000;

/**
 * Registers the repeatable IAM jobs with BullMQ's job scheduler when the worker starts. Upserting is
 * idempotent, so several workers can start at once. If Redis is down, it retries until it succeeds.
 */
@Injectable()
export class IamJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(IamJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(IAM_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(IamJob.PurgeSessions, PURGE_SESSIONS_SCHEDULE, {
        name: IamJob.PurgeSessions,
        data: {},
      });
      await this.queue.upsertJobScheduler(IamJob.ExpireInvitations, EXPIRE_INVITATIONS_SCHEDULE, {
        name: IamJob.ExpireInvitations,
        data: {},
      });
      await this.queue.upsertJobScheduler(IamJob.PurgeTokens, PURGE_TOKENS_SCHEDULE, {
        name: IamJob.PurgeTokens,
        data: {},
      });
    } catch (error) {
      this.logger.error(
        `Could not schedule the IAM jobs, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

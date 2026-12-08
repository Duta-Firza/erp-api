import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { APPROVALS_QUEUE } from '../approvals/jobs/approvals-jobs';
import { ATTENDANCE_QUEUE } from '../attendance/jobs/attendance.queue';
import {
  ATTENDANCE_DAYS_QUEUE,
  ATTENDANCE_GEOCODE_QUEUE,
} from '../attendance/jobs/attendance-jobs';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { IAM_QUEUE } from '../iam/jobs/iam.queue';
import { QUEUE_PREFIX } from '../jobs/queue-root.module';
import { SYSTEM_QUEUE } from '../jobs/system/system.queue';
import { LEAVE_QUEUE } from '../leave/jobs/leave-jobs';
import { IMPORTS_QUEUE } from '../people/imports/imports.queue';
import { PEOPLE_QUEUE } from '../people/jobs/people.queue';
import { EMAIL_QUEUE } from '../platform/email/email.queue';
import { NOTIFICATIONS_QUEUE } from '../platform/notifications/notification-jobs';
import { STORAGE_QUEUE } from '../platform/storage/jobs/storage.queue';
import { createRedisClient } from '../redis/redis.module';
import { scrubReason } from './scrub-text';

/** Every queue of the platform, as "Status sistem" lists them (OPS-04). */
export const MONITORED_QUEUES = [
  SYSTEM_QUEUE,
  EMAIL_QUEUE,
  NOTIFICATIONS_QUEUE,
  STORAGE_QUEUE,
  IAM_QUEUE,
  PEOPLE_QUEUE,
  IMPORTS_QUEUE,
  ATTENDANCE_QUEUE,
  ATTENDANCE_DAYS_QUEUE,
  ATTENDANCE_GEOCODE_QUEUE,
  APPROVALS_QUEUE,
  LEAVE_QUEUE,
] as const;

export interface QueueSnapshot {
  readonly name: string;
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
  readonly oldestWaitingSeconds: number | null;
  readonly recentFailures: readonly {
    readonly job: string;
    readonly failedAt: string;
    readonly attempts: number;
    readonly reason: string;
  }[];
}

export interface SchedulerSnapshot {
  readonly id: string;
  readonly queue: string;
  readonly job: string;
  readonly pattern: string | null;
  readonly every: number | null;
  readonly timezone: string;
  readonly nextRunAt: string | null;
}

/**
 * Reads the BullMQ queues for "Status sistem": counts, the oldest waiting job, the last five
 * failures and the job schedulers. It uses its own Redis connection that fails fast, so a Redis
 * outage never hangs the status page (the API's producers wait for Redis instead).
 */
@Injectable()
export class QueueInspector implements OnApplicationShutdown {
  private connection: Redis | undefined;
  private readonly queues = new Map<string, Queue>();

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {}

  async snapshot(name: string, now: Date = new Date()): Promise<QueueSnapshot> {
    const queue = this.queue(name);
    const [counts, oldest, failed] = await Promise.all([
      queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed'),
      queue.getJobs(['wait', 'prioritized'], 0, 0, true),
      queue.getFailed(0, 4),
    ]);
    const first = oldest[0];
    return {
      name,
      waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      failed: counts.failed ?? 0,
      oldestWaitingSeconds:
        first === undefined
          ? null
          : Math.max(0, Math.floor((now.getTime() - (first.timestamp + first.delay)) / 1000)),
      recentFailures: failed.slice(0, 5).map((job) => ({
        job: job.name,
        failedAt: new Date(job.finishedOn ?? job.timestamp).toISOString(),
        attempts: job.attemptsMade,
        reason: scrubReason(job.failedReason),
      })),
    };
  }

  async schedulers(name: string): Promise<SchedulerSnapshot[]> {
    const schedulers = await this.queue(name).getJobSchedulers(0, -1, true);
    return schedulers.map((scheduler) => ({
      id: scheduler.id ?? scheduler.key,
      queue: name,
      job: scheduler.name,
      pattern: scheduler.pattern ?? null,
      every: scheduler.every ?? null,
      timezone: scheduler.tz ?? 'UTC',
      nextRunAt: scheduler.next === undefined ? null : new Date(scheduler.next).toISOString(),
    }));
  }

  /** One job scheduler of a queue, or undefined when it does not exist. */
  async scheduler(name: string, id: string): Promise<SchedulerSnapshot | undefined> {
    const scheduler = await this.queue(name).getJobScheduler(id);
    if (scheduler === undefined || scheduler === null) {
      return undefined;
    }
    return {
      id,
      queue: name,
      job: scheduler.name,
      pattern: scheduler.pattern ?? null,
      every: scheduler.every ?? null,
      timezone: scheduler.tz ?? 'UTC',
      nextRunAt: scheduler.next === undefined ? null : new Date(scheduler.next).toISOString(),
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
    this.connection?.disconnect();
  }

  private queue(name: string): Queue {
    let queue = this.queues.get(name);
    if (queue === undefined) {
      this.connection ??= createRedisClient(this.env.REDIS_URL, 'erp-api-status');
      queue = new Queue(name, { connection: this.connection, prefix: QUEUE_PREFIX });
      // Errors surface on the calls (which have timeouts); keep the emitter from crashing.
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
    return queue;
  }
}

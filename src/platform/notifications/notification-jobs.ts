import { Injectable } from '@nestjs/common';
import type { JobsOptions } from 'bullmq';
import { DbContext } from '../../db/db-context';
import type { NotificationChannel } from './notification-types';

/** Queue of notification delivery and housekeeping (PLT-04), processed by the worker. */
export const NOTIFICATIONS_QUEUE = 'notifications';

export const NotificationJob = {
  /** One notification: email through PLT-03 and one push job per active subscription. */
  Deliver: 'notification.deliver',
  /** One push to one subscription. */
  Push: 'notification.push',
  /** Daily at 03:30 WIB: deletes notifications older than 180 days (group context). */
  Purge: 'notifications.purge',
} as const;

export interface DeliverNotificationJob {
  readonly notificationId: string;
  readonly userId: string;
  readonly type: string;
  readonly companyId: string | null;
  readonly payload: Record<string, unknown>;
  /** The caller's narrowing of the type's channels, if any. */
  readonly channels: readonly NotificationChannel[] | null;
}

/** The JSON a device receives (at most 2 KB, PLT-04): public texts only. */
export interface PushMessage {
  readonly v: 1;
  /** The notification ID, or null for a test push. */
  readonly id: string | null;
  readonly title: string;
  readonly body: string;
  /** The absolute web path to open. */
  readonly url: string;
  readonly tag: string;
}

export interface PushNotificationJob {
  readonly subscriptionId: string;
  readonly userId: string;
  readonly type: string;
  readonly message: PushMessage;
  readonly ttlSeconds: number;
}

/** Delivery jobs: completed ones are removed; failed ones keep the type, user and error only. */
export const DELIVER_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
} as const satisfies JobsOptions;

/** Push jobs: 5 attempts, backoff from 1 minute, `Retry-After` honoured (the custom strategy). */
export const PUSH_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'push' },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
} as const satisfies JobsOptions;

export const PUSH_BACKOFF_BASE_MS = 60_000;

/** 03:30 every day, Jakarta time. */
export const PURGE_SCHEDULE = { pattern: '30 3 * * *', tz: 'Asia/Jakarta' } as const;

/** Where delivery jobs go. The API and the worker register the BullMQ implementation. */
export interface NotificationJobSink {
  deliver(job: DeliverNotificationJob): Promise<void>;
  push(job: PushNotificationJob): Promise<void>;
}

/**
 * Enqueues notification delivery once the current transaction has committed
 * (`DbContext.afterCommit`), so a rolled-back change notifies nobody. Processes without queues (the
 * CLI) register no sink: their notifications are stored and never delivered by email or push.
 */
@Injectable()
export class NotificationJobs {
  private sink: NotificationJobSink | undefined;

  constructor(private readonly db: DbContext) {}

  register(sink: NotificationJobSink): void {
    this.sink = sink;
  }

  deliver(job: DeliverNotificationJob): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.deliver(job);
    });
  }

  /** A push job right away (test pushes, and the fan-out of a delivery job). */
  async push(job: PushNotificationJob): Promise<void> {
    if (this.sink === undefined) {
      throw new Error('Push jobs need the notifications queue');
    }
    await this.sink.push(job);
  }
}

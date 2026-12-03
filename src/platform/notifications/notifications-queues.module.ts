import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { withTimeout } from '../../jobs/with-timeout';
import {
  DELIVER_JOB_OPTIONS,
  type DeliverNotificationJob,
  NOTIFICATIONS_QUEUE,
  NotificationJob,
  type NotificationJobSink,
  NotificationJobs,
  PUSH_JOB_OPTIONS,
  type PushNotificationJob,
} from './notification-jobs';
import { NotificationsCoreModule } from './notifications-core.module';

/** How long enqueueing waits for Redis. */
const ENQUEUE_TIMEOUT_MS = 5_000;

/** The BullMQ side of `NotificationJobs`, registered when the module starts. */
@Injectable()
export class BullNotificationJobSink implements NotificationJobSink, OnModuleInit {
  constructor(
    private readonly jobs: NotificationJobs,
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this);
  }

  async deliver(job: DeliverNotificationJob): Promise<void> {
    await withTimeout(
      this.queue.add(NotificationJob.Deliver, job, DELIVER_JOB_OPTIONS),
      ENQUEUE_TIMEOUT_MS,
      () => new Error(`Timed out queueing ${NotificationJob.Deliver}`),
    );
  }

  async push(job: PushNotificationJob): Promise<void> {
    await withTimeout(
      this.queue.add(NotificationJob.Push, job, PUSH_JOB_OPTIONS),
      ENQUEUE_TIMEOUT_MS,
      () => new Error(`Timed out queueing ${NotificationJob.Push}`),
    );
  }
}

/**
 * The `notifications` queue for processes that deliver notifications (the API and the worker). It
 * registers the BullMQ sink with `NotificationJobs`.
 */
@Module({
  imports: [NotificationsCoreModule, BullModule.registerQueue({ name: NOTIFICATIONS_QUEUE })],
  providers: [BullNotificationJobSink],
  exports: [BullModule],
})
export class NotificationsQueuesModule {}

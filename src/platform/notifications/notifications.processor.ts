import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { type DeliveryResult, NotificationDelivery, PushRetryError } from './notification-delivery';
import {
  type DeliverNotificationJob,
  NOTIFICATIONS_QUEUE,
  NotificationJob,
  PUSH_BACKOFF_BASE_MS,
  type PushNotificationJob,
} from './notification-jobs';
import { NotificationsPurge } from './notifications-purge';

/**
 * The push backoff: exponential from 1 minute (1, 2, 4, 8 minutes), or the push service's
 * `Retry-After` when that is longer.
 */
export function pushBackoff(attemptsMade: number, _type?: string, error?: Error): number {
  const exponential = PUSH_BACKOFF_BASE_MS * 2 ** Math.max(0, attemptsMade - 1);
  const retryAfter =
    error instanceof PushRetryError && error.retryAfterSeconds !== null
      ? error.retryAfterSeconds * 1000
      : 0;
  return Math.max(exponential, retryAfter);
}

@Processor(NOTIFICATIONS_QUEUE, { settings: { backoffStrategy: pushBackoff } })
export class NotificationsProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(NotificationsProcessor.name);

  constructor(
    private readonly delivery: NotificationDelivery,
    private readonly purge: NotificationsPurge,
  ) {
    super();
  }

  async process(
    job: Job<DeliverNotificationJob | PushNotificationJob | Record<string, never>>,
  ): Promise<DeliveryResult | string | { purged: number; subscriptionsRemoved: number }> {
    switch (job.name) {
      case NotificationJob.Deliver:
        return runWithContext(systemContext(job.name), () =>
          this.delivery.deliver(job.data as DeliverNotificationJob),
        );
      case NotificationJob.Push:
        return runWithContext(systemContext(job.name), () =>
          this.delivery.push(job.data as PushNotificationJob),
        );
      case NotificationJob.Purge:
        return runWithContext(systemContext(job.name), () => this.purge.run());
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${NOTIFICATIONS_QUEUE}"`);
    }
  }

  /** Failed jobs keep only the type, the user and the error (PLT-04, as in PLT-03). */
  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error): Promise<void> {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
    if (job === undefined || job.name === NotificationJob.Purge) {
      return;
    }
    const finished =
      job.attemptsMade >= (job.opts.attempts ?? 1) || error instanceof UnrecoverableError;
    if (finished) {
      const data = job.data as { type?: unknown; userId?: unknown };
      await job.updateData({ type: data.type, userId: data.userId }).catch(() => undefined);
    }
  }
}

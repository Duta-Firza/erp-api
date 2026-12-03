import { Inject, Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmailService } from '../email/email.service';
import {
  type DeliverNotificationJob,
  NotificationJobs,
  type PushMessage,
  type PushNotificationJob,
} from './notification-jobs';
import { notificationUrl } from './notification-links';
import { NotificationPreferencesService } from './notification-preferences.service';
import { DEFAULT_PUSH_TTL_SECONDS, NotificationTypes } from './notification-types';
import { PUSH_SENDER, type PushSender, topicOf } from './push/push-sender';
import { PushSubscriptionsService } from './push/push-subscriptions.service';

/** The push payload limit (PLT-04): 2 KB of JSON. */
export const MAX_PUSH_PAYLOAD_BYTES = 2048;

export interface DeliveryResult {
  readonly email: boolean;
  readonly pushes: number;
  readonly skipped?: 'user_inactive' | 'type_unknown';
}

/** A push to retry later (429, 5xx, network), with the push service's `Retry-After`. */
export class PushRetryError extends Error {
  override readonly name = 'PushRetryError';

  constructor(
    message: string,
    readonly retryAfterSeconds: number | null,
  ) {
    super(message);
  }
}

/**
 * Delivers notifications in the worker (PLT-04): `notification.deliver` reads the person's
 * settings, language, email address and account status, queues the email on PLT-03's queue and one
 * `notification.push` job per active subscription; `notification.push` sends one encrypted push.
 */
@Injectable()
export class NotificationDelivery {
  private readonly logger = new Logger(NotificationDelivery.name);

  constructor(
    private readonly types: NotificationTypes,
    private readonly preferences: NotificationPreferencesService,
    private readonly users: UsersService,
    private readonly companies: CompaniesService,
    private readonly emails: EmailService,
    private readonly subscriptions: PushSubscriptionsService,
    private readonly jobs: NotificationJobs,
    @Inject(PUSH_SENDER) private readonly sender: PushSender,
  ) {}

  async deliver(job: DeliverNotificationJob): Promise<DeliveryResult> {
    const user = await this.users.findById(job.userId);
    if (user === undefined || user.status !== 'active') {
      return { email: false, pushes: 0, skipped: 'user_inactive' };
    }
    const definition = this.types.get(job.type);
    if (definition === undefined) {
      return { email: false, pushes: 0, skipped: 'type_unknown' };
    }
    const payload = definition.schema.parse(job.payload);
    const settings = await this.preferences.effective(user.id, definition);
    const allows = (channel: 'email' | 'push') =>
      job.channels === null || job.channels.includes(channel);
    const company = job.companyId === null ? null : await this.companies.find(job.companyId);
    const rendered = definition.render(user.locale, payload, 'public');
    const url = notificationUrl(company ?? null, rendered.path);

    let email = false;
    if (settings.email && allows('email')) {
      if (definition.emailTemplate !== undefined) {
        await this.emails.send({
          template: definition.emailTemplate.template,
          to: user.email,
          locale: user.locale,
          companyId: job.companyId,
          data: definition.emailTemplate.data(payload, {
            user,
            company: company === undefined || company === null ? null : company,
          }),
        });
      } else {
        await this.emails.send({
          template: 'notification',
          to: user.email,
          locale: user.locale,
          companyId: job.companyId,
          data: { title: rendered.title, body: rendered.body, path: url },
        });
      }
      email = true;
    }

    let pushes = 0;
    if (settings.push && allows('push') && this.sender.enabled) {
      const targets = await this.subscriptions.targetsOf(user.id);
      for (const ended of targets.ended) {
        await this.subscriptions.removeBySystem(ended.id, 'session_ended');
      }
      const message: PushMessage = {
        v: 1,
        id: job.notificationId,
        title: rendered.title,
        body: rendered.body,
        url,
        tag: definition.tag?.(payload) ?? `${job.type}:${job.notificationId}`,
      };
      for (const target of targets.active) {
        await this.jobs.push({
          subscriptionId: target.id,
          userId: user.id,
          type: job.type,
          message,
          ttlSeconds: definition.ttlSeconds ?? DEFAULT_PUSH_TTL_SECONDS,
        });
        pushes += 1;
      }
    }
    return { email, pushes };
  }

  /**
   * Sends one push. Gone subscriptions (`404`, `410`) and key mismatches (`403`) are deleted;
   * `429`, `5xx` and network errors throw {@link PushRetryError} for a retry.
   */
  async push(job: PushNotificationJob): Promise<'sent' | 'removed' | 'skipped'> {
    const subscription = await this.subscriptions.find(job.subscriptionId);
    if (subscription === undefined || subscription.userId !== job.userId || !this.sender.enabled) {
      return 'skipped';
    }
    if (!(await this.subscriptions.sessionActive(subscription))) {
      await this.subscriptions.removeBySystem(subscription.id, 'session_ended');
      return 'removed';
    }
    let result: Awaited<ReturnType<PushSender['send']>>;
    try {
      result = await this.sender.send(subscription, pushPayload(job.message), {
        ttlSeconds: job.ttlSeconds,
        topic: topicOf(job.message.tag),
      });
    } catch (error) {
      await this.subscriptions.recordFailure(subscription.id);
      throw new PushRetryError(
        `Push request failed: ${error instanceof Error ? error.message : String(error)}`,
        null,
      );
    }
    if (result.status >= 200 && result.status < 300) {
      await this.subscriptions.recordSuccess(subscription.id);
      return 'sent';
    }
    if (result.status === 404 || result.status === 410) {
      await this.subscriptions.removeBySystem(subscription.id, 'gone');
      return 'removed';
    }
    if (result.status === 403) {
      await this.subscriptions.removeBySystem(subscription.id, 'key_changed');
      return 'removed';
    }
    await this.subscriptions.recordFailure(subscription.id);
    if (result.status === 429 || result.status >= 500) {
      throw new PushRetryError(`Push service answered ${result.status}`, result.retryAfterSeconds);
    }
    this.logger.warn(`Push service refused a ${job.type} push with ${result.status}`);
    throw new UnrecoverableError(`Push service answered ${result.status}`);
  }
}

/** The push JSON, with the text shortened when the whole would exceed 2 KB. */
export function pushPayload(message: PushMessage): string {
  let body = message.body;
  let json = JSON.stringify({ ...message, body });
  while (Buffer.byteLength(json, 'utf8') > MAX_PUSH_PAYLOAD_BYTES && body.length > 0) {
    body = `${body.slice(0, Math.max(0, body.length - 64)).trimEnd()}…`;
    if (body === '…') {
      body = '';
    }
    json = JSON.stringify({ ...message, body });
  }
  return json;
}

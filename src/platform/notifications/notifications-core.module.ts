import { Global, Module } from '@nestjs/common';
import { APP_ENV } from '../../config/config.module';
import { type AppEnv, mailAddressOf } from '../../config/env';
import { NotificationService } from './notification.service';
import { NotificationJobs } from './notification-jobs';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationTypes } from './notification-types';
import { NonePushSender, PUSH_SENDER, type PushSender } from './push/push-sender';
import { PushSubscriptionsService } from './push/push-subscriptions.service';
import { WebPushSender } from './push/web-push-sender';

/** The `webpush` sender when VAPID keys are set, else `none` (ADR 0013). */
export function pushSenderFor(env: AppEnv): PushSender {
  if (env.WEB_PUSH_VAPID_PUBLIC_KEY === undefined || env.WEB_PUSH_VAPID_PRIVATE_KEY === undefined) {
    return new NonePushSender();
  }
  return new WebPushSender({
    publicKey: env.WEB_PUSH_VAPID_PUBLIC_KEY,
    privateKey: env.WEB_PUSH_VAPID_PRIVATE_KEY,
    subject: env.WEB_PUSH_SUBJECT ?? `mailto:${mailAddressOf(env.MAIL_FROM)}`,
  });
}

/**
 * Notifications without HTTP (PLT-04): the type registry, `NotificationService`, the settings and
 * the push subscriptions. Global, like the audit log, because every business module sends
 * notifications and registers its types; one registry serves the whole process. Delivery needs
 * `NotificationsQueuesModule` (API, worker); the CLI stores notifications without delivering them.
 */
@Global()
@Module({
  providers: [
    { provide: PUSH_SENDER, inject: [APP_ENV], useFactory: (env: AppEnv) => pushSenderFor(env) },
    NotificationTypes,
    NotificationJobs,
    NotificationService,
    NotificationPreferencesService,
    PushSubscriptionsService,
  ],
  exports: [
    PUSH_SENDER,
    NotificationTypes,
    NotificationJobs,
    NotificationService,
    NotificationPreferencesService,
    PushSubscriptionsService,
  ],
})
export class NotificationsCoreModule {}

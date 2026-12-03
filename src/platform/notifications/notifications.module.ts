import { Module } from '@nestjs/common';
import { IamCoreModule } from '../../iam/iam-core.module';
import { OrgCoreModule } from '../../org/org-core.module';
import { NotificationReader } from './notification-reader';
import {
  MyNotificationSettingsController,
  NotificationsController,
  PushConfigController,
  TestPushRateLimit,
} from './notifications.controller';
import { NotificationsCoreModule } from './notifications-core.module';
import { NotificationsQueuesModule } from './notifications-queues.module';

/** Notifications for the API (PLT-04): the list, the settings and push subscriptions. */
@Module({
  imports: [NotificationsCoreModule, NotificationsQueuesModule, IamCoreModule, OrgCoreModule],
  controllers: [NotificationsController, MyNotificationSettingsController, PushConfigController],
  providers: [NotificationReader, TestPushRateLimit],
})
export class NotificationsModule {}

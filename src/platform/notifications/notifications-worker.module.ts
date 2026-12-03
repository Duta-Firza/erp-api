import { Module } from '@nestjs/common';
import { IamCoreModule } from '../../iam/iam-core.module';
import { OrgCoreModule } from '../../org/org-core.module';
import { EmailModule } from '../email/email.module';
import { NotificationDelivery } from './notification-delivery';
import { NotificationsProcessor } from './notifications.processor';
import { NotificationsCoreModule } from './notifications-core.module';
import { NotificationsJobScheduler } from './notifications-job-scheduler';
import { NotificationsPurge } from './notifications-purge';
import { NotificationsQueuesModule } from './notifications-queues.module';

/**
 * The notifications part of the worker (PLT-04): delivery by email (PLT-03) and Web Push, and the
 * daily purge.
 */
@Module({
  imports: [
    NotificationsCoreModule,
    NotificationsQueuesModule,
    EmailModule,
    IamCoreModule,
    OrgCoreModule,
  ],
  providers: [
    NotificationDelivery,
    NotificationsPurge,
    NotificationsProcessor,
    NotificationsJobScheduler,
  ],
})
export class NotificationsWorkerModule {}

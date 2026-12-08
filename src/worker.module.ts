import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { ApprovalsWorkerModule } from './approvals/approvals-worker.module';
import { AttendanceWorkerModule } from './attendance/attendance-worker.module';
import { LifecycleLogger } from './common/lifecycle/lifecycle-logger';
import { ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { DatabaseModule } from './db/database.module';
import { IamWorkerModule } from './iam/iam-worker.module';
import { queueRootModule } from './jobs/queue-root.module';
import { SystemProcessor } from './jobs/system/system.processor';
import { SYSTEM_QUEUE } from './jobs/system/system.queue';
import { SystemJobScheduler } from './jobs/system/system-job-scheduler';
import { LeaveWorkerModule } from './leave/leave-worker.module';
import { loggingModule } from './logging/logging.module';
import { MonitoringWorkerModule } from './monitoring/monitoring-worker.module';
import { PeopleWorkerModule } from './people/people-worker.module';
import { EmailWorkerModule } from './platform/email/email-worker.module';
import { FeedbackCoreModule } from './platform/feedback/feedback-core.module';
import { NotificationsCoreModule } from './platform/notifications/notifications-core.module';
import { NotificationsWorkerModule } from './platform/notifications/notifications-worker.module';
import { PlatformModule } from './platform/platform.module';
import { StorageModule } from './platform/storage/storage.module';
import { StorageWorkerModule } from './platform/storage/storage-worker.module';
import { RedisModule } from './redis/redis.module';

/** Root module of the worker process: BullMQ processors, no HTTP server. */
@Module({})
export class WorkerModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(env),
        loggingModule('erp-worker'),
        DatabaseModule,
        // Redis for the invitation rate limit (PPL-04 imports invite new accounts, IAM-03).
        RedisModule,
        PlatformModule,
        NotificationsCoreModule,
        StorageModule,
        queueRootModule(),
        BullModule.registerQueue({ name: SYSTEM_QUEUE }),
        EmailWorkerModule,
        StorageWorkerModule,
        IamWorkerModule,
        PeopleWorkerModule,
        AttendanceWorkerModule.forRoot(env),
        ApprovalsWorkerModule,
        LeaveWorkerModule,
        NotificationsWorkerModule,
        // OPS-06: the feedback purge (system queue) and the feedback notification types.
        FeedbackCoreModule,
        // OPS-04: the heartbeat and the job monitor of every processor.
        MonitoringWorkerModule,
      ],
      providers: [LifecycleLogger, SystemProcessor, SystemJobScheduler],
    };
  }
}

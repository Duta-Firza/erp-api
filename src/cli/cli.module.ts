import { type DynamicModule, Module } from '@nestjs/common';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { AttendanceCoreModule } from '../attendance/attendance-core.module';
import { ConfigModule } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DatabaseModule } from '../db/database.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { queueRootModule } from '../jobs/queue-root.module';
import { LeaveCoreModule } from '../leave/leave-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { EmailModule } from '../platform/email/email.module';
import { NotificationsCoreModule } from '../platform/notifications/notifications-core.module';
import { NotificationsQueuesModule } from '../platform/notifications/notifications-queues.module';
import { PlatformModule } from '../platform/platform.module';
import { StorageModule } from '../platform/storage/storage.module';

export interface CliModuleOptions {
  /**
   * Load the BullMQ queues (Redis), for commands that enqueue jobs: `email:test`, and `mfa:reset`
   * (the user's notification email).
   */
  readonly queues?: boolean;
}

/**
 * Root module of `pnpm cli`: the domain services without HTTP. Only commands that enqueue jobs load
 * the queues (and so need Redis). The CLI connects with the runtime role (`DATABASE_URL`, erp_app)
 * after the migrations have run.
 */
@Module({})
export class CliModule {
  static forRoot(env: AppEnv, options: CliModuleOptions = {}): DynamicModule {
    return {
      module: CliModule,
      imports: [
        ConfigModule.forRoot(env),
        DatabaseModule,
        PlatformModule,
        NotificationsCoreModule,
        StorageModule,
        IamCoreModule,
        OrgCoreModule,
        PeopleCoreModule,
        AttendanceCoreModule,
        ApprovalsCoreModule,
        LeaveCoreModule,
        ...(options.queues === true
          ? [queueRootModule(), EmailModule, NotificationsQueuesModule]
          : []),
      ],
    };
  }
}

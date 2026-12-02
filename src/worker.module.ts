import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { LifecycleLogger } from './common/lifecycle/lifecycle-logger';
import { ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { DatabaseModule } from './db/database.module';
import { IamWorkerModule } from './iam/iam-worker.module';
import { queueRootModule } from './jobs/queue-root.module';
import { SystemProcessor } from './jobs/system/system.processor';
import { SYSTEM_QUEUE } from './jobs/system/system.queue';
import { loggingModule } from './logging/logging.module';
import { PeopleWorkerModule } from './people/people-worker.module';
import { EmailWorkerModule } from './platform/email/email-worker.module';
import { PlatformModule } from './platform/platform.module';
import { StorageModule } from './platform/storage/storage.module';
import { StorageWorkerModule } from './platform/storage/storage-worker.module';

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
        PlatformModule,
        StorageModule,
        queueRootModule(),
        BullModule.registerQueue({ name: SYSTEM_QUEUE }),
        EmailWorkerModule,
        StorageWorkerModule,
        IamWorkerModule,
        PeopleWorkerModule,
      ],
      providers: [LifecycleLogger, SystemProcessor],
    };
  }
}

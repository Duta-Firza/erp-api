import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { LifecycleLogger } from './common/lifecycle/lifecycle-logger';
import { ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { queueRootModule } from './jobs/queue-root.module';
import { SystemProcessor } from './jobs/system/system.processor';
import { SYSTEM_QUEUE } from './jobs/system/system.queue';
import { loggingModule } from './logging/logging.module';

/** Root module of the worker process: BullMQ processors, no HTTP server. */
@Module({})
export class WorkerModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(env),
        loggingModule('erp-worker'),
        queueRootModule(),
        BullModule.registerQueue({ name: SYSTEM_QUEUE }),
      ],
      providers: [LifecycleLogger, SystemProcessor],
    };
  }
}

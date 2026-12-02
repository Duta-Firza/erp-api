import { BullModule } from '@nestjs/bullmq';
import type { DynamicModule } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { redisOptionsFromUrl } from '../redis/redis-options';

/** Prefix of every BullMQ key in Redis. */
export const QUEUE_PREFIX = 'erp';

/** Shared BullMQ connection. Import once per process, next to `BullModule.registerQueue(...)`. */
export function queueRootModule(): DynamicModule {
  return BullModule.forRootAsync({
    inject: [APP_ENV],
    useFactory: (env: AppEnv) => ({
      connection: { ...redisOptionsFromUrl(env.REDIS_URL), connectionName: 'erp-queue' },
      prefix: QUEUE_PREFIX,
      // Keep a short history for debugging instead of every job forever. Queues can override it.
      defaultJobOptions: {
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    }),
  });
}

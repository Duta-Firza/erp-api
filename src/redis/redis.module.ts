import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { redisOptionsFromUrl } from './redis-options';

/** Shared ioredis client for cache-style use (readiness today; sessions and rate limits later). */
export const REDIS = Symbol('REDIS');

const logger = new Logger('Redis');

export function createRedisClient(url: string, connectionName: string): Redis {
  const client = new Redis({
    ...redisOptionsFromUrl(url),
    connectionName,
    // Connect on the first command, so the app starts while Redis is still coming up.
    lazyConnect: true,
    // Fail a command after one reconnect attempt instead of queueing it forever.
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });

  // Log connection trouble once per outage, not on every reconnect attempt.
  let healthy = true;
  client.on('ready', () => {
    if (!healthy) {
      logger.log('Redis connection restored');
    }
    healthy = true;
  });
  client.on('error', (error: Error) => {
    if (healthy) {
      logger.warn(`Redis connection error: ${error.message}`);
    }
    healthy = false;
  });
  return client;
}

@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [APP_ENV],
      useFactory: (env: AppEnv) => createRedisClient(env.REDIS_URL, 'erp-api'),
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.redis.status === 'ready') {
      await this.redis.quit();
    } else {
      this.redis.disconnect();
    }
  }
}

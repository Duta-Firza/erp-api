import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { inject } from 'vitest';
import type { AppEnv } from '../../src/config/env';
import { WorkerModule } from '../../src/worker.module';
import { TEST_ENV } from './test-env';

/**
 * The real worker on the integration PostgreSQL and on its own Redis database, so its queues never
 * see jobs of other test files (Redis has 16 databases; 0 is shared by the other tests).
 */
export async function startTestWorker(
  redisDb: number,
  env: Partial<AppEnv> = {},
): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(
    WorkerModule.forRoot({
      ...TEST_ENV,
      DATABASE_URL: inject('databaseUrl'),
      REDIS_URL: redisUrlWithDb(redisDb),
      ...env,
    }),
    { logger: false, abortOnError: false },
  );
}

/** The integration Redis with database `db` selected. */
export function redisUrlWithDb(db: number): string {
  const url = new URL(inject('redisUrl'));
  url.pathname = `/${db}`;
  return url.toString();
}

import type { AppEnv } from '../../src/config/env';

/**
 * Environment for tests that do not need real services. The URLs point at a closed port: the pool
 * and the Redis client connect lazily, so nothing tries to connect unless a test asks for it.
 */
export const TEST_ENV: AppEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://erp_app:unused@127.0.0.1:1/erp',
  REDIS_URL: 'redis://127.0.0.1:1',
};

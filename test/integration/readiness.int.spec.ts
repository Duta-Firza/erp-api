import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, inject, it } from 'vitest';
import type { AppEnv } from '../../src/config/env';
import { readinessProblemSchema, readinessResponseSchema } from '../../src/health/health.schemas';
import { closedPort } from '../support/closed-port';
import { createTestApp } from '../support/create-test-app';

describe('readiness against real services', () => {
  let app: NestFastifyApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const realEnv = (): Partial<AppEnv> => ({
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
  });

  it('returns 200 when PostgreSQL (as erp_app) and Redis answer', async () => {
    app = await createTestApp({ env: realEnv() });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(200);
    expect(readinessResponseSchema.parse(response.json()).checks).toEqual({
      database: { status: 'up', latencyMs: expect.any(Number) },
      redis: { status: 'up', latencyMs: expect.any(Number) },
    });
  });

  it('returns 503 when PostgreSQL is down', async () => {
    const port = await closedPort();
    app = await createTestApp({
      env: { ...realEnv(), DATABASE_URL: `postgres://erp_app:x@127.0.0.1:${port}/erp` },
    });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = readinessProblemSchema.parse(response.json());
    expect(body.code).toBe('NOT_READY');
    expect(body.checks.database.status).toBe('down');
    expect(body.checks.redis.status).toBe('up');
  });

  it('returns 503 when Redis is down', async () => {
    const port = await closedPort();
    app = await createTestApp({ env: { ...realEnv(), REDIS_URL: `redis://127.0.0.1:${port}` } });
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    const body = readinessProblemSchema.parse(response.json());
    expect(body.checks.database.status).toBe('up');
    expect(body.checks.redis.status).toBe('down');
  });

  it('keeps liveness at 200 while dependencies are down', async () => {
    const [dbPort, redisPort] = [await closedPort(), await closedPort()];
    app = await createTestApp({
      env: {
        DATABASE_URL: `postgres://erp_app:x@127.0.0.1:${dbPort}/erp`,
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
      },
    });
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/health/ready' })).statusCode).toBe(503);
  });
});

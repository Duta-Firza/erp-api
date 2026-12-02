import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseHealthIndicator, RedisHealthIndicator } from '../../src/health/health.indicators';
import { readinessProblemSchema, readinessResponseSchema } from '../../src/health/health.schemas';
import { createTestApp } from '../support/create-test-app';

const up = { check: async () => undefined };
const down = {
  check: async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
  },
};

async function appWith(database: typeof up, redis: typeof up): Promise<NestFastifyApplication> {
  return createTestApp({
    override: (builder) =>
      builder
        .overrideProvider(DatabaseHealthIndicator)
        .useValue(database)
        .overrideProvider(RedisHealthIndicator)
        .useValue(redis),
  });
}

describe('GET /api/health (liveness)', () => {
  let app: NestFastifyApplication | undefined;
  afterEach(async () => app?.close());

  it('returns 200 without touching any dependency', async () => {
    // Both indicators fail: liveness must not care.
    app = await appWith(down, down);
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('GET /api/health/ready (readiness)', () => {
  let app: NestFastifyApplication | undefined;
  afterEach(async () => app?.close());

  it('returns 200 with every check up', async () => {
    app = await appWith(up, up);
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(200);
    const body = readinessResponseSchema.parse(response.json());
    expect(body).toEqual({
      status: 'ok',
      checks: {
        database: { status: 'up', latencyMs: expect.any(Number) },
        redis: { status: 'up', latencyMs: expect.any(Number) },
      },
    });
  });

  it.each([
    ['PostgreSQL', down, up, { database: 'down', redis: 'up' }],
    ['Redis', up, down, { database: 'up', redis: 'down' }],
    ['both', down, down, { database: 'down', redis: 'down' }],
  ])('returns 503 problem+json when %s is down', async (_label, database, redis, expected) => {
    app = await appWith(database, redis);
    const response = await app.inject({ method: 'GET', url: '/api/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = readinessProblemSchema.parse(response.json());
    expect(body).toMatchObject({
      type: '/problems/not-ready',
      status: 503,
      code: 'NOT_READY',
      instance: '/api/health/ready',
      requestId: response.headers['x-request-id'],
    });
    expect(body.checks.database.status).toBe(expected.database);
    expect(body.checks.redis.status).toBe(expected.redis);
    // The failure reason is logged, never returned.
    expect(response.body).not.toContain('ECONNREFUSED');
  });
});

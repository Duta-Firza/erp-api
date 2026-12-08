import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app';
import { ProbeModule } from '../support/probe.module';
import { TEST_ENV } from '../support/test-env';

let app: NestFastifyApplication;

beforeAll(async () => {
  // PostgreSQL and Redis point at a closed port: nothing here may need them.
  app = await createTestApp({ imports: [ProbeModule] });
});

afterAll(async () => {
  await app.close();
});

const STRICT = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

describe('API security headers (OPS-05)', () => {
  it.each([
    ['a probe', 'GET', '/api/health', undefined, 200],
    ['a 401 problem', 'GET', '/api/v1/me', undefined, 401],
    ['a 403 problem', 'POST', '/api/v1/auth/login', {}, 403],
    ['a 404 problem', 'GET', '/api/v1/no-such-route', undefined, 404],
    ['a 409 problem', 'GET', '/api/v1/test-probe/problem', undefined, 409],
    [
      'a 422 problem',
      'POST',
      '/api/v1/test-probe/validation',
      { origin: TEST_ENV.APP_ORIGIN },
      422,
    ],
    ['a 500 problem', 'GET', '/api/v1/test-probe/crash', undefined, 500],
  ] as const)('are on %s, with no-store', async (_label, method, url, headers, status) => {
    const response = await app.inject({
      method,
      url,
      ...(headers === undefined ? {} : { headers }),
      ...(method === 'POST' ? { payload: {} } : {}),
    });
    expect(response.statusCode).toBe(status);
    expect(response.headers).toMatchObject({ ...STRICT, 'cache-control': 'no-store' });
  });

  it('keep the Cache-Control a handler set', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/test-probe/cached' });
    expect(response.headers).toMatchObject({ ...STRICT, 'cache-control': 'public, max-age=300' });
  });

  it('leave the strict CSP off Swagger UI, which needs its scripts', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/docs' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toBeUndefined();
    expect(response.headers['x-frame-options']).toBe('DENY');
  });
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../src/common/problem/problem.schema';
import { createTestApp } from '../support/create-test-app';
import { TEST_ENV } from '../support/test-env';

/**
 * Endpoints without a session: health, branding, login and its second step (OPS-05), password
 * reset (IAM-02), activation (IAM-03), the worker probe and the browser configuration (OPS-04).
 */
const PUBLIC_OPERATIONS = new Set([
  'getHealth',
  'getHealthReady',
  'getWorkerHealth',
  'getClientConfig',
  'getBranding',
  'login',
  'verifyMfa',
  'requestPasswordReset',
  'confirmPasswordReset',
  'checkActivation',
  'activateAccount',
]);

interface Operation {
  readonly method: string;
  readonly path: string;
  readonly operationId: string;
}

let app: NestFastifyApplication;
let operations: Operation[];

beforeAll(async () => {
  // PostgreSQL and Redis point at a closed port: nothing here may need them.
  app = await createTestApp();
  const document = (await app.inject({ method: 'GET', url: '/api/docs/openapi.json' })).json<{
    paths: Record<string, Record<string, { operationId: string }>>;
  }>();
  operations = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, operation]) => ({
      method: method.toUpperCase(),
      path: path.replaceAll(/\{[^}]+\}/g, '0190a6f0-0000-7000-8000-000000000000'),
      operationId: operation.operationId,
    })),
  );
});

afterAll(async () => {
  await app.close();
});

describe('authentication guard', () => {
  it('returns 401 UNAUTHENTICATED on every non-public endpoint without a cookie', async () => {
    const protectedOperations = operations.filter((op) => !PUBLIC_OPERATIONS.has(op.operationId));
    expect(protectedOperations.length).toBeGreaterThan(0);
    for (const operation of protectedOperations) {
      const response = await app.inject({
        method: operation.method as 'GET',
        url: operation.path,
        headers: { origin: TEST_ENV.APP_ORIGIN },
        ...(operation.method === 'GET' || operation.method === 'DELETE' ? {} : { payload: {} }),
      });
      expect(response.statusCode, `${operation.method} ${operation.path}`).toBe(401);
      expect(problemSchema.parse(response.json()).code).toBe('UNAUTHENTICATED');
    }
  });

  it('returns 401 for a malformed session cookie and clears it', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/me',
      cookies: { erp_session: 'not-a-token' },
    });
    expect(response.statusCode).toBe(401);
    expect(String(response.headers['set-cookie'])).toMatch(/^erp_session=; Max-Age=0; .*Path=\//);
  });
});

describe('origin check (CSRF)', () => {
  it.each([
    ['a foreign Origin', { origin: 'https://evil.example' }],
    ['no Origin', {}],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
  ])('refuses a login with %s', async (_label, headers) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers,
      payload: { email: 'ayu@example.test', password: 'x' },
    });
    expect(response.statusCode).toBe(403);
    expect(problemSchema.parse(response.json()).code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('refuses a logout from another origin before checking the session', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: 'https://evil.example' },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('login with Redis down', () => {
  it.each([
    ['the app Origin', { origin: TEST_ENV.APP_ORIGIN }],
    ['Sec-Fetch-Site: same-origin', { 'sec-fetch-site': 'same-origin' }],
  ])('fails closed with 503 (request sent with %s)', async (_label, headers) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers,
      payload: { email: 'ayu@example.test', password: 'whatever-password' },
    });
    expect(response.statusCode).toBe(503);
    expect(problemSchema.parse(response.json()).code).toBe('SERVICE_UNAVAILABLE');
  });

  it('validates the body first (422)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: TEST_ENV.APP_ORIGIN },
      payload: { email: 'ayu@example.test', password: 'x', remember: true },
    });
    expect(response.statusCode).toBe(422);
  });
});

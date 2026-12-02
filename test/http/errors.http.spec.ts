import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../src/common/problem/problem.schema';
import { createTestApp } from '../support/create-test-app';
import { ProbeModule } from '../support/probe.module';
import { TEST_ENV } from '../support/test-env';

let app: NestFastifyApplication;

/** State-changing requests must come from the app's origin (IAM-01). */
const fromApp = { origin: TEST_ENV.APP_ORIGIN };

beforeAll(async () => {
  app = await createTestApp({ imports: [ProbeModule] });
});

afterAll(async () => {
  await app.close();
});

function expectProblem(
  response: Awaited<ReturnType<NestFastifyApplication['inject']>>,
  status: number,
) {
  expect(response.statusCode).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  const body = problemSchema.parse(response.json());
  expect(body.status).toBe(status);
  expect(body.requestId).toBe(response.headers['x-request-id']);
  return body;
}

describe('unknown routes', () => {
  it.each(['/api/nope', '/api/v1/nope', '/nope'])('returns a 404 problem for %s', async (url) => {
    const body = expectProblem(await app.inject({ method: 'GET', url: `${url}?token=abc` }), 404);
    expect(body).toMatchObject({
      type: '/problems/not-found',
      title: 'Not found',
      code: 'NOT_FOUND',
      instance: url,
      detail: `No route matches GET ${url}.`,
    });
  });

  it('returns a 404 problem for an unsupported method', async () => {
    expectProblem(await app.inject({ method: 'DELETE', url: '/api/health' }), 404);
  });
});

describe('request validation', () => {
  it('passes a valid body through', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/test-probe/validation',
      headers: fromApp,
      payload: { name: 'Ayu', age: 30 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ name: 'Ayu', age: 30 });
  });

  it('returns 422 VALIDATION_FAILED with every invalid field', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/test-probe/validation',
      headers: fromApp,
      payload: { name: '', age: 'thirty', address: { city: '' }, role: 'admin' },
    });

    const body = expectProblem(response, 422);
    expect(body).toMatchObject({
      type: '/problems/validation-failed',
      title: 'Validation failed',
      code: 'VALIDATION_FAILED',
      detail: 'One or more fields are invalid.',
      instance: '/api/v1/test-probe/validation',
    });
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'name', code: 'too_small' }),
        expect.objectContaining({ path: 'age', code: 'invalid_type' }),
        expect.objectContaining({ path: 'address.city', code: 'too_small' }),
        expect.objectContaining({ path: 'role', code: 'unrecognized_keys' }),
      ]),
    );
    expect(body.errors).toHaveLength(4);
  });

  it('rejects a missing body', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/test-probe/validation',
      headers: fromApp,
    });
    const body = expectProblem(response, 422);
    expect(body.errors?.length).toBeGreaterThan(0);
  });

  it('validates query parameters and rejects unknown ones', async () => {
    const tooSmall = expectProblem(
      await app.inject({ method: 'GET', url: '/api/v1/test-probe/query?limit=0' }),
      422,
    );
    expect(tooSmall.errors).toEqual([
      expect.objectContaining({ path: 'limit', code: 'too_small' }),
    ]);

    const unknown = expectProblem(
      await app.inject({ method: 'GET', url: '/api/v1/test-probe/query?sort=name' }),
      422,
    );
    expect(unknown.errors).toEqual([expect.objectContaining({ path: 'sort' })]);

    const ok = await app.inject({ method: 'GET', url: '/api/v1/test-probe/query?limit=20' });
    expect(ok.json()).toEqual({ limit: 20 });
  });

  it('returns a 400 problem for malformed JSON', async () => {
    const body = expectProblem(
      await app.inject({
        method: 'POST',
        url: '/api/v1/test-probe/validation',
        headers: { 'content-type': 'application/json' },
        payload: '{"name": ',
      }),
      400,
    );
    expect(body.code).toBe('BAD_REQUEST');
  });

  it('returns a 415 problem for an unsupported content type', async () => {
    const body = expectProblem(
      await app.inject({
        method: 'POST',
        url: '/api/v1/test-probe/validation',
        headers: { 'content-type': 'application/xml' },
        payload: '<name>x</name>',
      }),
      415,
    );
    expect(body.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });
});

describe('error mapping', () => {
  it('maps a ProblemException to its status and code', async () => {
    const body = expectProblem(
      await app.inject({ method: 'GET', url: '/api/v1/test-probe/problem' }),
      409,
    );
    expect(body).toMatchObject({
      type: '/problems/probe-conflict',
      code: 'PROBE_CONFLICT',
      detail: 'Probe conflict.',
    });
  });

  it('returns 500 INTERNAL_ERROR without stack or internals', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/test-probe/crash' });
    const body = expectProblem(response, 500);
    expect(body).toMatchObject({
      code: 'INTERNAL_ERROR',
      detail: 'An unexpected error occurred.',
    });
    expect(response.body).not.toMatch(/hunter2|db-internal|stack|at .*\.ts/);
  });
});

describe('response serialization', () => {
  it('strips fields the response schema does not declare', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/test-probe/serialized' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 'p-1', name: 'Probe' });
  });
});

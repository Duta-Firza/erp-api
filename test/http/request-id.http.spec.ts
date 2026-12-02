import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

describe('X-Request-Id', () => {
  it('echoes a safe incoming ID', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-request-id': 'web-01J9ZQ4XKQ.abc_1' },
    });
    expect(response.headers['x-request-id']).toBe('web-01J9ZQ4XKQ.abc_1');
  });

  it('generates a UUIDv7 when the header is missing, unique per request', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/health' });
    const second = await app.inject({ method: 'GET', url: '/api/health' });
    expect(first.headers['x-request-id']).toMatch(UUID_V7);
    expect(second.headers['x-request-id']).toMatch(UUID_V7);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });

  it.each(['a'.repeat(65), 'has spaces', '<script>alert(1)</script>'])(
    'replaces the unsafe incoming ID %s',
    async (unsafe) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-request-id': unsafe },
      });
      expect(response.headers['x-request-id']).toMatch(UUID_V7);
    },
  );

  it('uses the same ID in the header and in problem bodies', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/missing',
      headers: { 'x-request-id': 'trace-42' },
    });
    expect(response.headers['x-request-id']).toBe('trace-42');
    expect(response.json()).toMatchObject({ requestId: 'trace-42' });
  });
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setMonitoringService } from '../../src/monitoring/sentry';
import { createTestApp } from '../support/create-test-app';
import { ProbeModule } from '../support/probe.module';
import { type CapturedSentry, captureSentry, flushSentry } from '../support/sentry';
import { TEST_ENV } from '../support/test-env';

/** Everything the request below carries that must never reach Sentry. */
const PERSONAL = [
  'andi.pratama@example.test',
  'Andi Pratama',
  'Andi%20Pratama',
  '081234567890',
  '+62 812-3456-7890',
  '-6.200012',
  '106.816666',
  's3ss10n-t0k3n',
  'eyJhbGciOiJIUzI1NiJ9.payload.sig',
  'k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2hI8jK1lM',
  'hunter2',
];

let app: NestFastifyApplication;
let sentry: CapturedSentry;
let baseUrl: string;

beforeAll(async () => {
  sentry = captureSentry();
  setMonitoringService('api');
  app = await createTestApp({ imports: [ProbeModule] });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
});

afterAll(async () => {
  await app?.close();
  await sentry?.close();
});

beforeEach(() => {
  sentry.clear();
});

describe('Sentry capture in the API (OPS-04)', () => {
  it('sends one scrubbed event for an unexpected 5xx', async () => {
    const response = await fetch(
      `${baseUrl}/api/v1/test-probe/crash?search=Andi%20Pratama&token=k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2hI8jK1lM#frag`,
      {
        method: 'POST',
        headers: {
          origin: TEST_ENV.APP_ORIGIN,
          'content-type': 'application/json',
          authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
          cookie: 'erp_session=s3ss10n-t0k3n',
          'user-agent': 'Mozilla/5.0 (Linux; Android 14)',
          'x-request-id': 'probe-request-1',
        },
        body: JSON.stringify({
          email: 'andi.pratama@example.test',
          fullName: 'Andi Pratama',
          phone: '+62 812-3456-7890',
          location: '-6.200012,106.816666',
          password: 'hunter2',
        }),
      },
    );
    expect(response.status).toBe(500);
    await flushSentry();

    const events = sentry.events();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      release: 'erp-api@0123456789ab',
      environment: 'test',
      transaction: 'POST /api/v1/test-probe/crash',
      tags: {
        service: 'api',
        requestId: 'probe-request-1',
        route: 'POST /api/v1/test-probe/crash',
      },
    });
    // The SDK attached the request from the real HTTP server; the scrubber kept its path and two
    // headers.
    expect(event?.request).toEqual({
      method: 'POST',
      url: '/api/v1/test-probe/crash',
      headers: {
        'user-agent': 'Mozilla/5.0 (Linux; Android 14)',
        'x-request-id': 'probe-request-1',
      },
    });
    expect(event?.exception).toMatchObject({
      values: [{ type: 'Error', value: 'Could not notify [email] at [phone] near [coords]' }],
    });
    const serialized = sentry.bodies.join('\n');
    for (const value of PERSONAL) {
      expect(serialized, value).not.toContain(value);
    }
    expect(serialized).not.toMatch(/"cookies"|"query_string"|"data":\{"email"/);
  });

  it('sends nothing for expected problems (4xx and ProblemException)', async () => {
    const conflict = await fetch(`${baseUrl}/api/v1/test-probe/problem`);
    expect(conflict.status).toBe(409);
    const invalid = await fetch(`${baseUrl}/api/v1/test-probe/validation`, {
      method: 'POST',
      headers: { origin: TEST_ENV.APP_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '' }),
    });
    expect(invalid.status).toBe(422);
    const notFound = await fetch(`${baseUrl}/api/v1/nothing-here`);
    expect(notFound.status).toBe(404);
    await flushSentry();
    expect(sentry.events()).toEqual([]);
  });
});

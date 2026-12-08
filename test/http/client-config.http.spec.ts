import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { clientConfigSchema } from '../../src/monitoring/monitoring.schemas';
import { createTestApp } from '../support/create-test-app';

// Each test boots its own app (different settings), which takes a while on a busy machine.
describe('GET /api/v1/client-config (OPS-04)', { timeout: 20_000 }, () => {
  let app: NestFastifyApplication | undefined;
  afterEach(async () => app?.close());

  it('has no Sentry configuration without SENTRY_WEB_DSN', async () => {
    app = await createTestApp({ env: { APP_ENVIRONMENT: 'staging' } });
    const response = await app.inject({ method: 'GET', url: '/api/v1/client-config' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    expect(clientConfigSchema.parse(response.json())).toEqual({
      environment: 'staging',
      sentry: null,
    });
  });

  it('hands out the browser DSN and its sample rate, never the API DSN', async () => {
    app = await createTestApp({
      env: {
        SENTRY_DSN: 'https://api-key@o1.ingest.de.sentry.io/2',
        SENTRY_WEB_DSN: 'https://web-key@o1.ingest.de.sentry.io/3',
        SENTRY_WEB_TRACES_SAMPLE_RATE: 0.2,
      },
    });
    const response = await app.inject({ method: 'GET', url: '/api/v1/client-config' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      environment: 'test',
      sentry: { dsn: 'https://web-key@o1.ingest.de.sentry.io/3', tracesSampleRate: 0.2 },
    });
    expect(response.body).not.toContain('api-key');
  });
});

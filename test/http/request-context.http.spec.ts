import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app';
import { ProbeModule } from '../support/probe.module';

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createTestApp({ imports: [ProbeModule] });
});

afterAll(async () => {
  await app.close();
});

describe('request context', () => {
  it('is readable from handler code, with the request ID, IP and user agent', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/test-probe/context',
      remoteAddress: '198.51.100.23',
      headers: { 'x-request-id': 'ctx-1', 'user-agent': `agent/${'x'.repeat(600)}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      requestId: string;
      ip: string;
      userAgent: string;
      actor: string;
    }>();
    expect(body).toMatchObject({ requestId: 'ctx-1', ip: '198.51.100.23', actor: 'anonymous' });
    expect(body.userAgent).toHaveLength(500);
  });

  it('keeps concurrent requests apart', async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `parallel-${index}`);
    const bodies = await Promise.all(
      ids.map((id) =>
        app
          .inject({
            method: 'GET',
            url: '/api/v1/test-probe/context',
            headers: { 'x-request-id': id },
          })
          .then((response) => response.json<{ requestId: string }>()),
      ),
    );
    expect(bodies.map((body) => body.requestId)).toEqual(ids);
  });
});

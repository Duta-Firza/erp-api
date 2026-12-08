import { Writable } from 'node:stream';
import { Global, Module } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOG_DESTINATION } from '../../src/logging/logging.module';
import { createTestApp } from '../support/create-test-app';
import { ProbeModule } from '../support/probe.module';

const lines: Record<string, unknown>[] = [];
const capture = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    lines.push(JSON.parse(chunk.toString('utf8')) as Record<string, unknown>);
    callback();
  },
});

@Global()
@Module({
  providers: [{ provide: LOG_DESTINATION, useValue: capture }],
  exports: [LOG_DESTINATION],
})
class LogCaptureModule {}

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createTestApp({
    imports: [ProbeModule, LogCaptureModule],
    env: { LOG_LEVEL: 'warn', SLOW_REQUEST_MS: 20 },
  });
});

afterAll(async () => {
  await app?.close();
});

describe('the slow request log (OPS-07)', () => {
  it('writes one warn line with the route pattern, never the query string', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/test-probe/slow?token=k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2',
      headers: { 'x-request-id': 'slow-1' },
    });
    expect(response.statusCode).toBe(200);
    const slow = lines.filter((line) => line.msg === 'slow request');
    expect(slow).toEqual([
      expect.objectContaining({
        level: 40,
        context: 'SlowRequest',
        requestId: 'slow-1',
        method: 'GET',
        route: '/api/v1/test-probe/slow',
        status: 200,
        userId: null,
      }),
    ]);
    expect(slow[0]?.durationMs).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(lines)).not.toContain('k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2');
  });

  it('writes nothing for a fast request', async () => {
    lines.length = 0;
    await app.inject({ method: 'GET', url: '/api/health' });
    expect(lines.filter((line) => line.msg === 'slow request')).toEqual([]);
  });
});

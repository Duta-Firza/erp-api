import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { requestContextOf } from '../common/context/request-context';
import { slowRequestEntry } from './slow-request';

function request(values: { url: string; route?: string }): FastifyRequest {
  return {
    id: 'req-9',
    method: 'GET',
    url: values.url,
    ip: '10.0.0.1',
    headers: {},
    raw: {},
    routeOptions: { url: values.route },
  } as unknown as FastifyRequest;
}

const reply = (elapsedTime: number) =>
  ({ elapsedTime, statusCode: 200 }) as unknown as FastifyReply;

describe('slowRequestEntry (OPS-07)', () => {
  it('describes a request slower than the threshold with its route pattern and user', () => {
    const slow = request({
      url: '/api/v1/employees/7?search=Andi',
      route: '/api/v1/employees/:id',
    });
    requestContextOf(slow).actor = { type: 'user', userId: 'u-1', sessionId: null };
    expect(slowRequestEntry(slow, reply(1234.4), 1000)).toEqual({
      requestId: 'req-9',
      method: 'GET',
      route: '/api/v1/employees/:id',
      status: 200,
      durationMs: 1234,
      userId: 'u-1',
    });
  });

  it('falls back to the path without the query string', () => {
    const entry = slowRequestEntry(
      request({ url: '/api/v1/unknown?token=abc' }),
      reply(1500),
      1000,
    );
    expect(entry).toMatchObject({ route: '/api/v1/unknown', userId: null });
    expect(JSON.stringify(entry)).not.toContain('token');
  });

  it('is null at or below the threshold', () => {
    expect(slowRequestEntry(request({ url: '/x' }), reply(1000), 1000)).toBeNull();
  });
});

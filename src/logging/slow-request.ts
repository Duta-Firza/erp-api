import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requestContextOf } from '../common/context/request-context';
import { pathOfUrl } from '../monitoring/scrub-text';

/** The fields of a "slow request" line (OPS-07). Never the query string, a header or the body. */
export interface SlowRequestEntry {
  readonly requestId: string;
  readonly method: string;
  /** The route pattern (`/api/v1/employees/:id`); the path without a query when none matched. */
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
  readonly userId: string | null;
}

/** The entry of a request slower than `thresholdMs`, or null. */
export function slowRequestEntry(
  request: FastifyRequest,
  reply: FastifyReply,
  thresholdMs: number,
): SlowRequestEntry | null {
  const durationMs = Math.round(reply.elapsedTime);
  if (durationMs <= thresholdMs) {
    return null;
  }
  const actor = requestContextOf(request).actor;
  return {
    requestId: String(request.id),
    method: request.method,
    route: request.routeOptions.url ?? pathOfUrl(request.url),
    status: reply.statusCode,
    durationMs,
    userId: actor.type === 'user' ? actor.userId : null,
  };
}

export interface SlowRequestLogger {
  warn(entry: SlowRequestEntry, message: string): void;
}

/**
 * Writes one `warn` line "slow request" for every response slower than `thresholdMs`
 * (`SLOW_REQUEST_MS`, OPS-07), after the response is sent.
 */
export function registerSlowRequestLog(
  fastify: FastifyInstance,
  thresholdMs: number,
  logger: SlowRequestLogger,
): void {
  fastify.addHook('onResponse', async (request, reply) => {
    const entry = slowRequestEntry(request, reply, thresholdMs);
    if (entry !== null) {
      logger.warn(entry, 'slow request');
    }
  });
}

import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { type LoggerOptions, stdTimeFunctions } from 'pino';
import type { Options as PinoHttpOptions } from 'pino-http';
import { userIdOfRawRequest } from '../common/context/request-context';
import type { AppEnv } from '../config/env';

/** Keys whose values never reach the logs, at the top level and nested. */
const SECRET_KEYS = [
  'password',
  'passwordHash',
  'currentPassword',
  'newPassword',
  'token',
  'accessToken',
  'refreshToken',
  'sessionToken',
  'idToken',
  'secret',
  'clientSecret',
  'apiKey',
  'authorization',
  'cookie',
] as const;

export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((key) => `*.${key}`),
];

export type LogSettings = Pick<AppEnv, 'NODE_ENV' | 'LOG_LEVEL'> &
  Partial<Pick<AppEnv, 'APP_ENVIRONMENT' | 'APP_RELEASE'>>;

/**
 * pino options shared by the API, the worker and the scripts: JSON lines with ISO UTC timestamps,
 * secrets redacted, `env` and `release` on every line (OPS-04), and pretty output only in
 * development.
 */
export function basePinoOptions(settings: LogSettings, name: string): LoggerOptions {
  return {
    name,
    level: settings.LOG_LEVEL,
    base: {
      pid: process.pid,
      hostname: hostname(),
      env: settings.APP_ENVIRONMENT ?? settings.NODE_ENV,
      release: settings.APP_RELEASE ?? null,
    },
    timestamp: stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' },
    ...(settings.NODE_ENV === 'development'
      ? {
          transport: {
            target: 'pino-pretty',
            options: { singleLine: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
          },
        }
      : {}),
  };
}

/**
 * Liveness probes run every few seconds and the worker probe every few minutes (OPS-04). Logging
 * them would only add noise.
 */
const UNLOGGED_PATHS = new Set(['/api/health', '/api/health/worker']);

/**
 * pino-http options for the API. Fastify assigns the request ID (see `createFastifyAdapter`), and
 * pino-http reuses it, so every log line written during a request carries the same `requestId`.
 */
export function httpLoggerOptions(settings: LogSettings, name: string): PinoHttpOptions {
  return {
    ...basePinoOptions(settings, name),
    quietReqLogger: true,
    customAttributeKeys: { reqId: 'requestId' },
    // The signed-in user's ID on the request line (OPS-04), known once the guards have run.
    customProps: (req: IncomingMessage) => {
      const userId = userIdOfRawRequest(req);
      return userId === null ? {} : { userId };
    },
    autoLogging: { ignore: (req: IncomingMessage) => UNLOGGED_PATHS.has(pathOf(originalUrl(req))) },
    customLogLevel: (_req: IncomingMessage, res: ServerResponse, error?: Error) => {
      if (error || res.statusCode >= 500) {
        return 'error';
      }
      return res.statusCode >= 400 ? 'warn' : 'info';
    },
    serializers: {
      // Log only what is needed to trace a request: no headers (cookies, tokens) and no query string.
      req: (req: { id?: unknown; method?: string; url?: string; remoteAddress?: string }) => ({
        id: req.id,
        method: req.method,
        path: pathOf(req.url),
        remoteAddress: req.remoteAddress,
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
  };
}

/** Middleware sees `req.url` relative to its mount path; `originalUrl` keeps the full path. */
function originalUrl(req: IncomingMessage): string | undefined {
  return 'originalUrl' in req && typeof req.originalUrl === 'string' ? req.originalUrl : req.url;
}

function pathOf(url: string | undefined): string {
  return (url ?? '/').split('?', 1)[0] ?? '/';
}

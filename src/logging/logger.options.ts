import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { type LoggerOptions, stdSerializers, stdTimeFunctions } from 'pino';
import type { Options as PinoHttpOptions } from 'pino-http';
import { userIdOfRawRequest } from '../common/context/request-context';
import type { AppEnv } from '../config/env';
import { stripQueryParams } from '../monitoring/scrub-text';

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
  // OPS-05: 2FA material.
  'recoveryCode',
  'recoveryCodes',
  'otpauthUri',
  'qrCodeSvg',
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
    // A failed query's error carries its parameter values (personal data): never log them.
    serializers: { err: serializeError },
    hooks: {
      logMethod(args, method) {
        method.apply(
          this,
          args.map((arg) => (typeof arg === 'string' ? stripQueryParams(arg) : arg)) as typeof args,
        );
      },
    },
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
 * pino's error serializer without the parameter values of a failed query: the `params` property is
 * dropped and the `params:` part of the message and the stack is removed.
 */
export function serializeError(error: Error): Record<string, unknown> {
  const serialized: Record<string, unknown> = { ...stdSerializers.err(error) };
  delete serialized.params;
  for (const key of ['message', 'stack'] as const) {
    const value = serialized[key];
    if (typeof value === 'string') {
      serialized[key] = stripQueryParams(value);
    }
  }
  return serialized;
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
      err: serializeError,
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

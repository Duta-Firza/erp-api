import type { IncomingMessage } from 'node:http';
import fastifyCookie from '@fastify/cookie';
import { Logger as NestLogger, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from '../app.module';
import { REQUEST_ID_HEADER, resolveRequestId } from '../common/http/request-id';
import { registerSecurityHeaders } from '../common/http/security-headers';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { registerSlowRequestLog } from '../logging/slow-request';
import { buildOpenApiDocument, setupApiDocs } from '../openapi/openapi';

/** Every route lives under /api. Business routes add a version: /api/v1/... */
export const GLOBAL_PREFIX = 'api';

/**
 * Fastify assigns the request ID before anything else runs: the caller's `X-Request-Id` when it is
 * safe, otherwise a new UUIDv7. pino-http, the problem filter and the response header all reuse it.
 *
 * `trustProxy` (`TRUST_PROXY`) decides whether `request.ip` comes from `X-Forwarded-For`. Behind
 * Caddy it must name the proxy, or every client shares Caddy's IP in rate limits and audit entries.
 */
export function createFastifyAdapter(
  options: { trustProxy?: AppEnv['TRUST_PROXY'] } = {},
): FastifyAdapter {
  return new FastifyAdapter({
    logger: false,
    requestIdHeader: false,
    trustProxy: toFastifyTrustProxy(options.trustProxy ?? false),
    genReqId: (request: IncomingMessage) => resolveRequestId(request.headers[REQUEST_ID_HEADER]),
  });
}

/** A hop count trusts that many proxies, counting from the server (Fastify's integer form). */
function toFastifyTrustProxy(
  value: AppEnv['TRUST_PROXY'],
): boolean | string | ((address: string, hop: number) => boolean) {
  return typeof value === 'number' ? (_address, hop) => hop < value : value;
}

export interface ConfigureOptions {
  /**
   * Serve Swagger UI and the OpenAPI JSON at `/api/docs` (`API_DOCS_ENABLED`, OPS-05). Off in
   * production by default, so the full API surface is not published.
   */
  readonly apiDocs?: boolean;
}

/**
 * Applies everything the API needs on top of its modules. Used by `main.ts`, the OpenAPI emitter and
 * the HTTP tests, so they all run the same application.
 */
export function configureApp(app: NestFastifyApplication, options: ConfigureOptions = {}): void {
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix(GLOBAL_PREFIX);
  // Controllers opt in with @Controller({ path: 'employees', version: '1' }) → /api/v1/employees.
  // Controllers without a version (health) stay unversioned.
  app.enableVersioning({ type: VersioningType.URI });

  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', async (request, reply) => {
    reply.header(REQUEST_ID_HEADER, request.id);
  });
  // OPS-05: security headers and `Cache-Control: no-store` on every /api response.
  registerSecurityHeaders(fastify);
  // OPS-07: one "slow request" line per response slower than SLOW_REQUEST_MS.
  registerSlowRequestLog(
    fastify,
    app.get<AppEnv>(APP_ENV).SLOW_REQUEST_MS,
    new NestLogger('SlowRequest'),
  );
  // Parses the `erp_session` cookie (IAM-01). Registered before Nest adds its routes.
  void fastify.register(fastifyCookie);

  if (options.apiDocs ?? true) {
    setupApiDocs(app, buildOpenApiDocument(app));
  }
}

/** Creates the configured API application without listening on a port. */
export async function createApp(env: AppEnv): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env),
    createFastifyAdapter({ trustProxy: env.TRUST_PROXY }),
    { bufferLogs: true, abortOnError: false },
  );
  configureApp(app, { apiDocs: env.API_DOCS_ENABLED });
  return app;
}

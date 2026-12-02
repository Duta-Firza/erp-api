import type { IncomingMessage } from 'node:http';
import { VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from '../app.module';
import { REQUEST_ID_HEADER, resolveRequestId } from '../common/http/request-id';
import type { AppEnv } from '../config/env';
import { buildOpenApiDocument, setupApiDocs } from '../openapi/openapi';

/** Every route lives under /api. Business routes add a version: /api/v1/... */
export const GLOBAL_PREFIX = 'api';

/**
 * Fastify assigns the request ID before anything else runs: the caller's `X-Request-Id` when it is
 * safe, otherwise a new UUIDv7. pino-http, the problem filter and the response header all reuse it.
 */
export function createFastifyAdapter(): FastifyAdapter {
  return new FastifyAdapter({
    logger: false,
    requestIdHeader: false,
    genReqId: (request: IncomingMessage) => resolveRequestId(request.headers[REQUEST_ID_HEADER]),
  });
}

/**
 * Applies everything the API needs on top of its modules. Used by `main.ts`, the OpenAPI emitter and
 * the HTTP tests, so they all run the same application.
 */
export function configureApp(app: NestFastifyApplication): void {
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix(GLOBAL_PREFIX);
  // Controllers opt in with @Controller({ path: 'employees', version: '1' }) → /api/v1/employees.
  // Controllers without a version (health) stay unversioned.
  app.enableVersioning({ type: VersioningType.URI });

  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', async (request, reply) => {
      reply.header(REQUEST_ID_HEADER, request.id);
    });

  setupApiDocs(app, buildOpenApiDocument(app));
}

/** Creates the configured API application without listening on a port. */
export async function createApp(env: AppEnv): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env),
    createFastifyAdapter(),
    { bufferLogs: true, abortOnError: false },
  );
  configureApp(app);
  return app;
}

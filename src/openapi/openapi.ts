import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { cleanupOpenApiDoc } from 'nestjs-zod';

/** Swagger UI. */
export const API_DOCS_PATH = 'api/docs';
/** The OpenAPI document as JSON. */
export const OPENAPI_JSON_PATH = 'api/docs/openapi.json';

/**
 * Builds the OpenAPI document from the zod DTOs and Swagger decorators of every registered
 * controller. It needs no listening server and no database or Redis connection.
 *
 * Operation IDs are the controller method names (`getHealth`, `getHealthReady`). The web app's
 * generated client turns them into function and hook names, so method names must be unique across
 * all controllers.
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Duta Firza ERP API')
    .setDescription(
      'REST API of the Duta Firza Group ERP. Errors use RFC 9457 `application/problem+json`.',
    )
    .setVersion('1.0.0')
    .build();

  const document = SwaggerModule.createDocument(app, config, {
    operationIdFactory: (_controllerKey, methodKey) => methodKey,
  });
  return cleanupOpenApiDoc(document);
}

/** Serves Swagger UI at /api/docs and the JSON document at /api/docs/openapi.json. */
export function setupApiDocs(app: INestApplication, document: OpenAPIObject): void {
  SwaggerModule.setup(API_DOCS_PATH, app, document, {
    useGlobalPrefix: false,
    jsonDocumentUrl: OPENAPI_JSON_PATH,
    raw: ['json'],
    customSiteTitle: 'Duta Firza ERP API',
  });
}

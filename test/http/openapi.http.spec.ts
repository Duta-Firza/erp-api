import { readFileSync } from 'node:fs';
import SwaggerParser from '@apidevtools/swagger-parser';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateOpenApiDocument, OPENAPI_FILE } from '../../src/openapi/generate';
import { serializeOpenApiDocument } from '../../src/openapi/normalize';
import { buildOpenApiDocument } from '../../src/openapi/openapi';
import {
  PERMISSION_MATRIX_FILE,
  renderPermissionMatrix,
} from '../../src/openapi/permission-matrix';
import { createTestApp } from '../support/create-test-app';

interface OpenApiOperation {
  operationId?: string;
  responses: Record<string, { content?: Record<string, { schema?: { $ref?: string } }> }>;
}
interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { schemas: Record<string, unknown> };
}

let app: NestFastifyApplication;
let served: OpenApiDocument;

beforeAll(async () => {
  app = await createTestApp();
  served = (await app.inject({ method: 'GET', url: '/api/docs/openapi.json' })).json();
});

afterAll(async () => {
  await app.close();
});

const operations = () => Object.values(served.paths).flatMap((pathItem) => Object.values(pathItem));

describe('OpenAPI', () => {
  it('serves Swagger UI at /api/docs', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/docs' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
  });

  it('serves neither Swagger UI nor the document when API_DOCS_ENABLED is false (OPS-05)', async () => {
    // What production gets by default (`API_DOCS_ENABLED` unset there).
    const closed = await createTestApp({ env: { API_DOCS_ENABLED: false } });
    try {
      for (const url of ['/api/docs', '/api/docs/openapi.json']) {
        expect((await closed.inject({ method: 'GET', url })).statusCode).toBe(404);
      }
    } finally {
      await closed.close();
    }
  });

  it('serves the document at /api/docs/openapi.json', () => {
    expect(served.openapi).toMatch(/^3\./);
    expect(served.paths['/api/health']?.get?.operationId).toBe('getHealth');
    expect(served.paths['/api/health/ready']?.get?.operationId).toBe('getHealthReady');
  });

  it('serves the same document that `pnpm openapi` writes', async () => {
    expect(serializeOpenApiDocument(await generateOpenApiDocument())).toBe(
      `${JSON.stringify(served, null, 2)}\n`,
    );
  });

  it('is a valid OpenAPI 3.0 document (what orval accepts)', async () => {
    // The validator dereferences in place, so it gets its own copy.
    const copy = JSON.parse(JSON.stringify(served)) as Parameters<typeof SwaggerParser.validate>[0];
    await expect(SwaggerParser.validate(copy)).resolves.toBeDefined();
    expect(served.openapi).toMatch(/^3\.0\./);
  });

  it('matches the committed openapi.json, which is also valid', async () => {
    const committed = JSON.parse(readFileSync(OPENAPI_FILE, 'utf8')) as Parameters<
      typeof SwaggerParser.validate
    >[0];
    await expect(SwaggerParser.validate(committed)).resolves.toBeDefined();
  });

  it('generates byte-identical output on every run', async () => {
    const [first, second] = await Promise.all([
      generateOpenApiDocument(),
      generateOpenApiDocument(),
    ]);
    expect(serializeOpenApiDocument(first)).toBe(serializeOpenApiDocument(second));
  });

  it('uses unique camelCase operation IDs (they become client function names)', () => {
    const ids = operations().map((operation) => operation.operationId);
    expect(ids.every((id) => typeof id === 'string' && /^[a-z][A-Za-z0-9]*$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names every schema component cleanly', () => {
    const names = Object.keys(served.components.schemas);
    expect(names).toEqual(
      expect.arrayContaining(['HealthResponse', 'Problem', 'ProblemFieldError']),
    );
    expect(names.every((name) => /^[A-Z][A-Za-z0-9]*$/.test(name))).toBe(true);
  });

  it('documents problem+json errors on every operation', () => {
    for (const operation of operations()) {
      expect(operation.responses.default?.content?.['application/problem+json']?.schema).toEqual({
        $ref: '#/components/schemas/Problem',
      });
    }
    expect(
      served.paths['/api/health/ready']?.get?.responses['503']?.content?.[
        'application/problem+json'
      ]?.schema,
    ).toEqual({ $ref: '#/components/schemas/ReadinessProblem' });
  });

  it('matches the committed permission matrix (OPS-05; `pnpm permission-matrix` rewrites it)', () => {
    const generated = renderPermissionMatrix(app, buildOpenApiDocument(app));
    expect(readFileSync(PERMISSION_MATRIX_FILE, 'utf8')).toBe(generated);
    expect(generated).not.toContain('| unknown |');
  });
});

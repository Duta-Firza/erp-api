import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from '../support/create-test-app';

interface OpenApiOperation {
  operationId?: string;
  responses: Record<string, { content?: Record<string, unknown> }>;
}
interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOperation>>;
}

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

describe('OpenAPI', () => {
  it('serves Swagger UI at /api/docs', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/docs' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
  });

  it('serves the document at /api/docs/openapi.json', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    expect(response.statusCode).toBe(200);

    const document = response.json<OpenApiDocument>();
    expect(document.openapi).toMatch(/^3\./);
    expect(document.paths['/api/health']?.get?.operationId).toBe('getHealth');
    expect(document.paths['/api/health/ready']?.get?.operationId).toBe('getHealthReady');
    expect(document.paths['/api/health/ready']?.get?.responses['503']?.content).toHaveProperty([
      'application/problem+json',
    ]);
  });

  it('uses unique operation IDs (they become client function names)', async () => {
    const document = (
      await app.inject({ method: 'GET', url: '/api/docs/openapi.json' })
    ).json<OpenApiDocument>();
    const ids = Object.values(document.paths).flatMap((operations) =>
      Object.values(operations).map((operation) => operation.operationId),
    );
    expect(ids.every((id) => typeof id === 'string' && /^[a-z][A-Za-z0-9]*$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

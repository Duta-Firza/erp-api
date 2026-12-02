import type { OpenAPIObject } from '@nestjs/swagger';
import { describe, expect, it } from 'vitest';
import { normalizeOpenApiDocument, serializeOpenApiDocument } from './normalize';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function documentWith(
  schemas: Record<string, unknown>,
  paths: Record<string, unknown> = {},
): OpenAPIObject {
  return {
    openapi: '3.0.0',
    info: { title: 'T', version: '1', contact: {} },
    servers: [],
    tags: [],
    paths,
    components: { schemas },
  } as OpenAPIObject;
}

describe('normalizeOpenApiDocument', () => {
  it('renames *_Output schemas, rewrites references and opens response objects', () => {
    const document = normalizeOpenApiDocument(
      documentWith(
        {
          Item_Output: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tags: { type: 'object', additionalProperties: { type: 'string' } },
              child: ref('Child_Output'),
            },
          },
          Child_Output: { type: 'object', additionalProperties: false, properties: {} },
        },
        {
          '/items': {
            get: {
              operationId: 'getItem',
              responses: {
                '200': { content: { 'application/json': { schema: ref('Item_Output') } } },
              },
            },
          },
        },
      ),
    );

    expect(Object.keys(document.components?.schemas ?? {})).toEqual(['Child', 'Item']);
    expect(document.components?.schemas?.Item).toEqual({
      type: 'object',
      properties: {
        child: ref('Child'),
        // Schema-valued additionalProperties (a record) is meaningful and stays.
        tags: { type: 'object', additionalProperties: { type: 'string' } },
      },
    });
    expect(serializeOpenApiDocument(document)).not.toContain('_Output');
  });

  it('merges input and output variants of the same shape and keeps the strict input variant', () => {
    const document = normalizeOpenApiDocument(
      documentWith({
        Point: {
          type: 'object',
          additionalProperties: false,
          properties: { x: { type: 'number' } },
        },
        Point_Output: {
          type: 'object',
          additionalProperties: false,
          properties: { x: { type: 'number' } },
        },
      }),
    );
    expect(document.components?.schemas).toEqual({
      Point: { type: 'object', additionalProperties: false, properties: { x: { type: 'number' } } },
    });
  });

  it('keeps both variants when they really differ', () => {
    const document = normalizeOpenApiDocument(
      documentWith({
        Filter: { type: 'object', properties: { limit: { type: 'integer' } } },
        Filter_Output: {
          type: 'object',
          properties: { limit: { type: 'integer' } },
          required: ['limit'],
        },
      }),
    );
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(['Filter', 'Filter_Output']);
  });

  it('adds a default problem+json response to every operation that lacks one', () => {
    const document = normalizeOpenApiDocument(
      documentWith(
        {},
        {
          '/a': {
            parameters: [],
            get: {
              operationId: 'getA',
              parameters: [],
              responses: { '200': { description: 'ok' } },
            },
            post: {
              operationId: 'createA',
              responses: { '201': { description: 'created' }, default: { description: 'custom' } },
            },
          },
        },
      ),
    );
    const pathItem = document.paths['/a'];
    expect(pathItem?.get?.responses.default).toEqual({
      description: 'Any other error, as RFC 9457 problem details.',
      content: { 'application/problem+json': { schema: ref('Problem') } },
    });
    expect(pathItem?.post?.responses.default).toEqual({ description: 'custom' });
    expect(pathItem?.get).not.toHaveProperty('parameters');
  });

  it('drops empty placeholders and sorts keys deterministically', () => {
    const document = normalizeOpenApiDocument(
      documentWith({ Zeta: { type: 'object' }, Alpha: { type: 'object' } }),
    );
    expect(Object.keys(document)).toEqual(['openapi', 'info', 'paths', 'components']);
    expect(document.info).toEqual({ title: 'T', version: '1' });
    expect(Object.keys(document.components?.schemas ?? {})).toEqual(['Alpha', 'Zeta']);
  });

  it('removes propertyNames from record schemas and keeps additionalProperties', () => {
    const record = {
      type: 'object',
      nullable: true,
      propertyNames: { type: 'string' },
      additionalProperties: {},
    };
    const document = normalizeOpenApiDocument(
      documentWith(
        {
          Entry: {
            type: 'object',
            properties: {
              changes: record,
              nested: {
                type: 'array',
                items: { ...record, additionalProperties: { type: 'string' } },
              },
              // A property that happens to be called propertyNames is data, not a keyword.
              propertyNames: { type: 'string' },
            },
          },
        },
        {
          '/entries': {
            get: {
              operationId: 'getEntries',
              responses: {
                '200': { content: { 'application/json': { schema: record } } },
              },
            },
          },
        },
      ),
    );
    expect(document.components?.schemas?.Entry).toEqual({
      type: 'object',
      properties: {
        changes: { type: 'object', nullable: true, additionalProperties: {} },
        nested: {
          type: 'array',
          items: { type: 'object', nullable: true, additionalProperties: { type: 'string' } },
        },
        propertyNames: { type: 'string' },
      },
    });
    expect(serializeOpenApiDocument(document).match(/propertyNames/g)).toHaveLength(1);
    const ok = document.paths['/entries']?.get?.responses['200'];
    expect(
      ok !== undefined && 'content' in ok ? ok.content?.['application/json']?.schema : ok,
    ).toEqual({ type: 'object', nullable: true, additionalProperties: {} });
  });

  it('is idempotent', () => {
    const once = normalizeOpenApiDocument(
      documentWith({ A_Output: { type: 'object', additionalProperties: false } }),
    );
    expect(serializeOpenApiDocument(normalizeOpenApiDocument(once))).toBe(
      serializeOpenApiDocument(once),
    );
  });
});

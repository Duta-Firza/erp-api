import type { OpenAPIObject } from '@nestjs/swagger';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const SCHEMA_REF_PREFIX = '#/components/schemas/';
/** nestjs-zod names the response ("output") variant of a schema `<id>_Output`. */
const OUTPUT_SUFFIX = '_Output';
const TOP_LEVEL_ORDER = ['openapi', 'info', 'servers', 'tags', 'paths', 'components'];
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

export const PROBLEM_SCHEMA_NAME = 'Problem';

/**
 * Post-processes the generated OpenAPI document so the web client generator (orval) gets clean,
 * stable names and the file is byte-for-byte reproducible:
 *
 * 1. `Foo_Output` schemas become `Foo` when no different `Foo` exists. A `Foo` that differs only by
 *    `additionalProperties: false` (zod's input vs output view of the same schema) is merged into one.
 *    Response schemas lose `additionalProperties: false`: zod adds it because it strips unknown keys
 *    on output, but clients must accept new response fields (adding one is not a breaking change).
 *    Request schemas keep it, because `z.strictObject` really rejects unknown fields.
 * 2. Every operation gets a `default` response with the RFC 9457 `Problem` schema, because any
 *    endpoint can fail with problem+json.
 * 3. Empty placeholders (`servers: []`, `info.contact: {}`, `parameters: []`) are dropped.
 * 4. JSON Schema keywords that OpenAPI 3.0 schema objects do not allow are removed (see
 *    {@link UNSUPPORTED_SCHEMA_KEYWORDS}); zod emits them because it targets newer JSON Schema.
 * 5. Keys are sorted at every level (the top level uses the conventional OpenAPI order).
 *
 * A test validates the result against the OpenAPI 3.0 specification (test/http/openapi.http.spec.ts).
 */
export function normalizeOpenApiDocument(document: OpenAPIObject): OpenAPIObject {
  let json = toJson(document);
  json = stripUnsupportedSchemaKeywords(json);
  json = renameOutputSchemas(json);
  addDefaultProblemResponses(json);
  dropEmptyPlaceholders(json);
  // The JSON round trip keeps the OpenAPI structure; only key order and names changed.
  return sortKeys(json, true) as unknown as OpenAPIObject;
}

/** Stable text form: two-space indentation and a trailing newline. */
export function serializeOpenApiDocument(document: OpenAPIObject): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Keywords zod's JSON Schema output may contain that an OpenAPI 3.0 schema object rejects.
 * `z.record(z.string(), x)` emits `propertyNames: { type: 'string' }` next to
 * `additionalProperties: x`; dropping it keeps the same meaning for string keys, which is all
 * OpenAPI 3.0 can describe.
 */
export const UNSUPPORTED_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(['propertyNames']);

/** Maps whose keys are names chosen by us (property or schema names), not schema keywords. */
const NAME_MAPS = new Set(['properties', 'schemas']);

function stripUnsupportedSchemaKeywords(document: JsonObject): JsonObject {
  const strip = (value: Json, keysAreNames: boolean): Json => {
    if (Array.isArray(value)) {
      return value.map((item) => strip(item, false));
    }
    if (!isObject(value)) {
      return value;
    }
    const result: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      if (!keysAreNames && UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        continue;
      }
      result[key] = strip(child, !keysAreNames && NAME_MAPS.has(key));
    }
    return result;
  };
  return strip(document, false) as JsonObject;
}

function renameOutputSchemas(document: JsonObject): JsonObject {
  const schemas = objectAt(objectAt(document, 'components'), 'schemas');
  if (!schemas) {
    return document;
  }

  const renames = new Map<string, string>();
  /** Names whose input and output variants were the same shape: the input variant is kept. */
  const merged = new Set<string>();
  for (const name of Object.keys(schemas).sort()) {
    if (!name.endsWith(OUTPUT_SUFFIX)) {
      continue;
    }
    const base = name.slice(0, -OUTPUT_SUFFIX.length);
    const existing = schemas[base];
    const output = schemas[name];
    if (output === undefined) {
      continue;
    }
    if (existing === undefined) {
      renames.set(name, base);
    } else if (sameShape(existing, output)) {
      renames.set(name, base);
      merged.add(base);
    }
  }
  if (renames.size === 0) {
    return document;
  }

  const renamed = mapRefs(document, (ref) => {
    const target = renames.get(ref.slice(SCHEMA_REF_PREFIX.length));
    return target === undefined ? ref : `${SCHEMA_REF_PREFIX}${target}`;
  });
  const renamedSchemas = objectAt(objectAt(renamed, 'components'), 'schemas') ?? {};
  const result: JsonObject = {};
  for (const [name, schema] of Object.entries(renamedSchemas)) {
    const target = renames.get(name);
    if (target === undefined) {
      // Includes the input variant of a merged pair: it keeps a request's strictness.
      result[name] = schema;
    } else if (!merged.has(target)) {
      result[target] = stripClosedObjects(schema);
    }
  }
  const components = objectAt(renamed, 'components');
  if (components) {
    components.schemas = result;
  }
  return renamed;
}

/** True when two schemas differ at most in `additionalProperties: false` and `_Output` ref names. */
function sameShape(a: Json, b: Json): boolean {
  const canonical = (value: Json) =>
    JSON.stringify(
      sortKeys(stripClosedObjects(mapRefs(value, (ref) => ref.replace(/_Output$/, ''))), false),
    );
  return canonical(a) === canonical(b);
}

function addDefaultProblemResponses(document: JsonObject): void {
  const paths = objectAt(document, 'paths') ?? {};
  for (const pathItem of Object.values(paths)) {
    if (!isObject(pathItem)) {
      continue;
    }
    for (const [method, operation] of Object.entries(pathItem)) {
      const responses = HTTP_METHODS.has(method) ? objectAt(operation, 'responses') : undefined;
      if (responses && !('default' in responses)) {
        responses.default = {
          description: 'Any other error, as RFC 9457 problem details.',
          content: {
            'application/problem+json': {
              schema: { $ref: `${SCHEMA_REF_PREFIX}${PROBLEM_SCHEMA_NAME}` },
            },
          },
        };
      }
    }
  }
}

function dropEmptyPlaceholders(document: JsonObject): void {
  const info = objectAt(document, 'info');
  const contact = objectAt(info, 'contact');
  if (info && contact && Object.keys(contact).length === 0) {
    delete info.contact;
  }
  for (const key of ['servers', 'tags']) {
    const value = document[key];
    if (Array.isArray(value) && value.length === 0) {
      delete document[key];
    }
  }
  for (const pathItem of Object.values(objectAt(document, 'paths') ?? {})) {
    if (!isObject(pathItem)) {
      continue;
    }
    for (const operation of Object.values(pathItem)) {
      if (isObject(operation) && Array.isArray(operation.parameters)) {
        if (operation.parameters.length === 0) {
          delete operation.parameters;
        }
      }
    }
  }
}

function sortKeys(value: Json, topLevel: boolean): Json {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeys(item, false));
  }
  if (!isObject(value)) {
    return value;
  }
  const keys = Object.keys(value).sort((a, b) => {
    if (topLevel) {
      const rank = (key: string) => {
        const index = TOP_LEVEL_ORDER.indexOf(key);
        return index === -1 ? TOP_LEVEL_ORDER.length : index;
      };
      const byRank = rank(a) - rank(b);
      if (byRank !== 0) {
        return byRank;
      }
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const sorted: JsonObject = {};
  for (const key of keys) {
    const child = value[key];
    if (child !== undefined) {
      sorted[key] = sortKeys(child, false);
    }
  }
  return sorted;
}

/** Removes `additionalProperties: false`. Schema-valued `additionalProperties` (records) stay. */
function stripClosedObjects(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map(stripClosedObjects);
  }
  if (!isObject(value)) {
    return value;
  }
  const result: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (!(key === 'additionalProperties' && child === false)) {
      result[key] = stripClosedObjects(child);
    }
  }
  return result;
}

function mapRefs<T extends Json>(value: T, map: (ref: string) => string): T;
function mapRefs(value: Json, map: (ref: string) => string): Json {
  if (Array.isArray(value)) {
    return value.map((item) => mapRefs(item, map));
  }
  if (!isObject(value)) {
    return value;
  }
  const result: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    result[key] =
      key === '$ref' && typeof child === 'string' && child.startsWith(SCHEMA_REF_PREFIX)
        ? map(child)
        : mapRefs(child, map);
  }
  return result;
}

function toJson(document: OpenAPIObject): JsonObject {
  const json: unknown = JSON.parse(JSON.stringify(document));
  if (!isObject(json as Json)) {
    throw new Error('OpenAPI document is not an object');
  }
  return json as JsonObject;
}

function objectAt(value: Json | undefined, key: string): JsonObject | undefined {
  if (value === undefined || !isObject(value)) {
    return undefined;
  }
  const child = value[key];
  return child !== undefined && isObject(child) ? child : undefined;
}

function isObject(value: Json): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

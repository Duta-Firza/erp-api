/** A JSON value as stored in `audit_logs.changes`. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** One changed field of an update. */
export interface FieldChange {
  readonly from: JsonValue;
  readonly to: JsonValue;
}

/** `changes` of an update: only the fields that changed. */
export type AuditChanges = Record<string, FieldChange>;

/** `changes` of a create: the created values. */
export type AuditCreatedValues = Record<string, JsonValue>;

/** Replaces the value of a sensitive field. */
export const REDACTED = '[redacted]';

/** Bookkeeping fields that change on every update and say nothing about what changed. */
export const DEFAULT_IGNORED_FIELDS: readonly string[] = ['updatedAt', 'updatedBy'];

/**
 * Field names (lower case, without separators) whose values never reach the audit log. Any name that
 * ends in `hash`, `secret` or `token` is redacted too (`tokenHash`, `clientSecret`, `resetToken`).
 */
const SENSITIVE_FIELDS = new Set([
  'password',
  'newpassword',
  'currentpassword',
  'passwordhash',
  'token',
  'tokenhash',
  'secret',
  'apikey',
  'privatekey',
  'cookie',
  'authorization',
  // OPS-05: 2FA material never reaches an entry.
  'recoverycode',
  'recoverycodes',
  'otpauthuri',
  'qrcodesvg',
  'secretencrypted',
]);

export function isSensitiveField(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    SENSITIVE_FIELDS.has(normalized) ||
    normalized.endsWith('hash') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('token')
  );
}

export interface ChangeOptions {
  /** Fields left out entirely. Defaults to {@link DEFAULT_IGNORED_FIELDS}. */
  readonly ignore?: readonly string[];
}

/**
 * Builds `changes` for an update: the fields whose values differ between `before` and `after`, as
 * `{ field: { from, to } }`. Fields missing from `after` (not part of the update) are skipped.
 * Nested objects and arrays are compared by value. Sensitive fields that changed appear with
 * `"[redacted]"` on both sides, so the log shows that they changed but never their values.
 */
export function diffChanges(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  options: ChangeOptions = {},
): AuditChanges {
  const ignore = new Set(options.ignore ?? DEFAULT_IGNORED_FIELDS);
  const changes: AuditChanges = {};
  for (const key of Object.keys(after).sort()) {
    if (ignore.has(key) || after[key] === undefined) {
      continue;
    }
    // Compare binary values by content (they are redacted in the stored form).
    if (canonical(toJsonValue(before[key], true)) === canonical(toJsonValue(after[key], true))) {
      continue;
    }
    const from = toJsonValue(before[key]);
    const to = toJsonValue(after[key]);
    changes[key] = isSensitiveField(key)
      ? { from: REDACTED, to: REDACTED }
      : { from: redactNested(from), to: redactNested(to) };
  }
  return changes;
}

/** Builds `changes` for a create: every defined value, with sensitive fields redacted. */
export function createdValues(
  values: Readonly<Record<string, unknown>>,
  options: ChangeOptions = {},
): AuditCreatedValues {
  const ignore = new Set(options.ignore ?? DEFAULT_IGNORED_FIELDS);
  const result: AuditCreatedValues = {};
  for (const key of Object.keys(values).sort()) {
    if (ignore.has(key) || values[key] === undefined) {
      continue;
    }
    result[key] = isSensitiveField(key) ? REDACTED : redactNested(toJsonValue(values[key]));
  }
  return result;
}

export function hasChanges(changes: AuditChanges): boolean {
  return Object.keys(changes).length > 0;
}

/**
 * Converts a value to JSON the way it is stored: dates as ISO strings, binary data redacted (it is
 * only ever a hash or a key), bigints as strings, `undefined` dropped.
 */
export function toJsonValue(value: unknown, binaryAsHex = false): JsonValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return binaryAsHex ? `\\x${Buffer.from(value).toString('hex')}` : REDACTED;
  }
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return value.toString();
    case 'object':
      if (Array.isArray(value)) {
        return value.map((item) => toJsonValue(item, binaryAsHex));
      }
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, child]) => child !== undefined)
          .map(([key, child]) => [key, toJsonValue(child, binaryAsHex)]),
      );
    default:
      return null;
  }
}

/** Redacts sensitive keys inside nested objects and arrays. */
function redactNested(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(redactNested);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        isSensitiveField(key) ? REDACTED : redactNested(child),
      ]),
    );
  }
  return value;
}

/** JSON text with sorted keys, so objects compare by value whatever their key order. */
function canonical(value: JsonValue): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key] ?? null)]),
    );
  }
  return value;
}

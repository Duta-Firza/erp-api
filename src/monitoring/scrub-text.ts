/**
 * Pattern masking for text that leaves the process: Sentry events (ADR 0015) and the failure reasons
 * shown on "Status sistem" (OPS-04). Names cannot be found by a pattern, so code never puts names or
 * free text from users into error messages in the first place; this is the second layer.
 */

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** Two decimals with four or more digits after the point: `-6.20001, 106.81667`. */
const COORDINATE_PAIR = /-?\d{1,3}\.\d{4,}\s*[,;/ ]\s*-?\d{1,3}\.\d{4,}/g;
/** Indonesian numbers: `+62 812-3456-7890`, `6281234567890`, `081234567890`. */
const PHONE = /(?<![\w+])(?:\+62[\s-]?|62|0)8\d(?:[\s-]?\d){6,11}(?!\d)/g;
/** 32 or more base64url characters: session tokens, reset tokens, keys, signatures. */
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;
/** A UUID is an opaque ID (user, company, request), not a secret: it is kept. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Masks email addresses (`[email]`), Indonesian phone numbers (`[phone]`), coordinate pairs
 * (`[coords]`), `Bearer` values (`Bearer [token]`) and long tokens (`[token]`). UUIDs stay.
 */
export function maskText(value: string): string {
  return stripQueryParams(value)
    .replace(BEARER, 'Bearer [token]')
    .replace(EMAIL, '[email]')
    .replace(COORDINATE_PAIR, '[coords]')
    .replace(PHONE, '[phone]')
    .replace(LONG_TOKEN, (match) => (UUID.test(match) ? match : '[token]'));
}

/**
 * Drizzle writes the parameter values of a failed query into the error's message
 * (`Failed query: <sql>\nparams: <values>`), and the values are personal data. This removes the
 * `params:` part, up to the stack frames that follow it; the SQL with its placeholders stays.
 */
export function stripQueryParams(text: string): string {
  return text.replace(/\nparams: [\s\S]*?(?=\n {4}at |\ncaused by: |$)/g, '');
}

/** A URL without its query string and fragment, where tokens and search terms live. */
export function stripUrl(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

/** The path of a URL (absolute or relative), without the query string and the fragment. */
export function pathOfUrl(url: string): string {
  const stripped = stripUrl(url);
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(stripped);
  if (match !== null) {
    return match[1] ?? '/';
  }
  return stripped === '' ? '/' : stripped;
}

/** Longest failure reason shown on "Status sistem". */
export const REASON_MAX_LENGTH = 300;

/**
 * A job's failure reason for "Status sistem": its first line, at most 300 characters, masked. An
 * SMTP error can quote a recipient's address, and a database error a value.
 */
export function scrubReason(reason: string | null | undefined): string {
  const firstLine = (reason ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const masked = maskText(firstLine);
  return masked.length > REASON_MAX_LENGTH ? `${masked.slice(0, REASON_MAX_LENGTH - 1)}…` : masked;
}

/** Masks every string in a JSON-like value, recursively (Sentry `extra`, breadcrumb data). */
export function maskDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return maskText(value);
  }
  if (depth > 8 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskDeep(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = maskDeep(item, depth + 1);
  }
  return result;
}

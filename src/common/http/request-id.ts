import { randomBytes } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

/** Incoming request IDs are accepted only when they are short and made of safe characters. */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Returns the caller's `X-Request-Id` when it is safe to echo and log, otherwise a new UUIDv7.
 * Duplicate headers (an array) are rejected rather than guessed at.
 */
export function resolveRequestId(header: string | readonly string[] | undefined): string {
  if (typeof header === 'string' && SAFE_REQUEST_ID.test(header)) {
    return header;
  }
  return uuidv7();
}

/**
 * Generates a UUIDv7 (RFC 9562): a 48-bit Unix timestamp in milliseconds followed by random bits,
 * so IDs sort by creation time like the database's `uuidv7()`.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let timestamp = now;
  for (let index = 5; index >= 0; index--) {
    bytes[index] = timestamp % 256;
    timestamp = Math.floor(timestamp / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

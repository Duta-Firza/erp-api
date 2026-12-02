import { uuidv7 } from '../ids/uuidv7';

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

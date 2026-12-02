import { createHash, randomBytes } from 'node:crypto';

/** Name of the session cookie (ADR 0005). */
export const SESSION_COOKIE = 'erp_session';

/** A new 256-bit random session token, base64url-encoded (43 characters). */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** SHA-256 of the token: the only form stored in `sessions.token_hash`. */
export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Tokens we issue are exactly 43 base64url characters. Anything else is not looked up. */
export function isWellFormedSessionToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

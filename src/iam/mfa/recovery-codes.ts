import { randomInt } from 'node:crypto';
import { CROCKFORD_ALPHABET } from './base32';

/** Ten codes per set (OPS-05). */
export const RECOVERY_CODE_COUNT = 10;
/** Ten Crockford base32 characters: 50 bits each. */
export const RECOVERY_CODE_LENGTH = 10;
/** The app suggests making new codes when this many or fewer are left. */
export const RECOVERY_CODES_LOW = 3;

/** A new code as shown to the user: `XXXXX-XXXXX`. */
export function generateRecoveryCode(): string {
  let code = '';
  for (let index = 0; index < RECOVERY_CODE_LENGTH; index += 1) {
    code += CROCKFORD_ALPHABET[randomInt(CROCKFORD_ALPHABET.length)];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** A new set of distinct codes. */
export function generateRecoveryCodes(count: number = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(generateRecoveryCode());
  }
  return [...codes];
}

/**
 * The form that is hashed and compared: upper case, without spaces and hyphens. Returns `null`
 * when the input cannot be a recovery code, so no hash is checked for it.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const normalized = input.toUpperCase().replace(/[\s-]/g, '');
  if (normalized.length !== RECOVERY_CODE_LENGTH) {
    return null;
  }
  for (const char of normalized) {
    if (!CROCKFORD_ALPHABET.includes(char)) {
      return null;
    }
  }
  return normalized;
}

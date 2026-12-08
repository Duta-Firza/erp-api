/** The RFC 4648 base32 alphabet, used for TOTP secrets in authenticator apps. */
const RFC4648 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Crockford's base32 alphabet (no I, L, O or U), used for recovery codes. */
export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** RFC 4648 base32 without padding (authenticator apps accept it and the otpauth URI omits `=`). */
export function base32Encode(bytes: Uint8Array): string {
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += RFC4648[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) {
    output += RFC4648[(buffer << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decodes RFC 4648 base32, ignoring case, spaces and padding. Throws on any other character or on
 * leftover bits that are not zero (a truncated value).
 */
export function base32Decode(value: string): Buffer {
  const clean = value.replace(/[\s=]/g, '').toUpperCase();
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const index = RFC4648.indexOf(char);
    if (index < 0) {
      throw new Error('Not a base32 string');
    }
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) {
    throw new Error('Not a base32 string');
  }
  return Buffer.from(bytes);
}

/** `ABCD EFGH IJKL …`: the manual key as the setup screen shows it. */
export function groupsOfFour(value: string): string {
  return value.replace(/(.{4})(?=.)/g, '$1 ');
}

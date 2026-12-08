import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, groupsOfFour } from './base32';
import { generateTotpSecret, hotp, otpauthUri, timeStep, totp, verifyTotp } from './totp';

/** RFC 6238 appendix B: the SHA-1 seed is the ASCII string "12345678901234567890". */
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('TOTP (RFC 6238, ADR 0016)', () => {
  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('matches the SHA-1 test vector at T=%i', (seconds, expected) => {
    expect(totp(RFC_SECRET, new Date(seconds * 1000), 8)).toBe(expected);
  });

  it('matches the RFC 4226 HOTP values for 6 digits', () => {
    expect([0, 1, 2, 9].map((counter) => hotp(RFC_SECRET, counter))).toEqual([
      '755224',
      '287082',
      '359152',
      '520489',
    ]);
  });

  it('uses 30-second steps', () => {
    expect(timeStep(new Date(59_000))).toBe(1);
    expect(timeStep(new Date(60_000))).toBe(2);
  });

  it('makes a 20-byte random secret', () => {
    const a = generateTotpSecret();
    expect(a).toHaveLength(20);
    expect(a.equals(generateTotpSecret())).toBe(false);
  });
});

describe('verifyTotp', () => {
  const secret = generateTotpSecret();
  const now = new Date('2026-12-08T10:00:15Z');
  const step = timeStep(now);
  const codeAt = (offset: number) => hotp(secret, step + offset);

  it('accepts the current step and one step either way, and returns the step', () => {
    expect(verifyTotp(secret, codeAt(0), now, null)).toBe(step);
    expect(verifyTotp(secret, codeAt(-1), now, null)).toBe(step - 1);
    expect(verifyTotp(secret, codeAt(1), now, null)).toBe(step + 1);
  });

  it('refuses codes two steps away', () => {
    expect(verifyTotp(secret, codeAt(-2), now, null)).toBeNull();
    expect(verifyTotp(secret, codeAt(2), now, null)).toBeNull();
  });

  it('refuses a code whose step is not greater than the last used one (no replay)', () => {
    expect(verifyTotp(secret, codeAt(0), now, step)).toBeNull();
    expect(verifyTotp(secret, codeAt(-1), now, step)).toBeNull();
    expect(verifyTotp(secret, codeAt(1), now, step)).toBe(step + 1);
  });

  it('refuses malformed codes', () => {
    for (const code of ['', '12345', '1234567', 'abcdef', ` ${codeAt(0)}`]) {
      expect(verifyTotp(secret, code, now, null)).toBeNull();
    }
  });
});

describe('base32 and the otpauth URI', () => {
  it('encodes and decodes RFC 4648 base32 without padding', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('mzxw 6ytb oi==').toString()).toBe('foobar');
    const secret = generateTotpSecret();
    expect(base32Encode(secret)).toHaveLength(32);
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
    expect(() => base32Decode('M1')).toThrow();
  });

  it('groups the manual key in fours', () => {
    expect(groupsOfFour('ABCDEFGHIJ')).toBe('ABCD EFGH IJ');
  });

  it('builds the Key URI format with the issuer and the parameters', () => {
    expect(
      otpauthUri({ issuer: 'BILO', account: 'ayu@example.test', secret: Buffer.from('foobar') }),
    ).toBe(
      'otpauth://totp/BILO:ayu%40example.test?secret=MZXW6YTBOI&issuer=BILO&algorithm=SHA1&digits=6&period=30',
    );
  });
});

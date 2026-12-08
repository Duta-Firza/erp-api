import { describe, expect, it } from 'vitest';
import { PasswordHasher } from '../passwords/password-hasher';
import {
  generateRecoveryCode,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  RECOVERY_CODE_COUNT,
} from './recovery-codes';

describe('recovery codes (OPS-05)', () => {
  it('are ten characters of Crockford base32, shown as XXXXX-XXXXX', () => {
    for (let index = 0; index < 50; index += 1) {
      expect(generateRecoveryCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    }
  });

  it('come in sets of ten distinct codes', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
  });

  it('are normalized to upper case without spaces and hyphens', () => {
    expect(normalizeRecoveryCode('abcde-fgh12')).toBe('ABCDEFGH12');
    expect(normalizeRecoveryCode(' ABCDE FGH12 ')).toBe('ABCDEFGH12');
    expect(normalizeRecoveryCode('ABCDE-FGH1')).toBeNull();
    expect(normalizeRecoveryCode('ABCDE-FGHIL')).toBeNull();
    expect(normalizeRecoveryCode('ABCDE-FGH12-X')).toBeNull();
  });

  it('check against their argon2id hash in normalized form', async () => {
    const hasher = new PasswordHasher();
    const code = generateRecoveryCode();
    const hash = await hasher.hash(normalizeRecoveryCode(code) ?? '');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await hasher.verify(hash, normalizeRecoveryCode(code.toLowerCase()) ?? '')).toBe(true);
    expect(await hasher.verify(hash, normalizeRecoveryCode(generateRecoveryCode()) ?? '')).toBe(
      false,
    );
  });
});

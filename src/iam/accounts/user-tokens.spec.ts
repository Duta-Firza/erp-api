import { describe, expect, it } from 'vitest';
import {
  ACTIVATION_TOKEN_TTL_MS,
  PASSWORD_RESET_TOKEN_TTL_MS,
  rejectionOf,
} from './user-tokens.service';

const now = new Date('2026-12-02T10:00:00Z');
const usable = {
  purpose: 'password_reset' as const,
  usedAt: null,
  revokedAt: null,
  expiresAt: new Date(now.getTime() + 60_000),
};

describe('account token lifecycle', () => {
  it('accepts an unused, unrevoked token of the purpose before its expiry', () => {
    expect(rejectionOf(usable, 'password_reset', now)).toBeNull();
  });

  it('refuses a token of another purpose', () => {
    expect(rejectionOf(usable, 'activation', now)).toBe('wrong_purpose');
  });

  it('refuses a used or revoked token', () => {
    expect(rejectionOf({ ...usable, usedAt: now }, 'password_reset', now)).toBe('used');
    expect(rejectionOf({ ...usable, revokedAt: now }, 'password_reset', now)).toBe('revoked');
  });

  it('refuses a token at and after its expiry', () => {
    expect(rejectionOf({ ...usable, expiresAt: now }, 'password_reset', now)).toBe('expired');
    expect(
      rejectionOf({ ...usable, expiresAt: new Date(now.getTime() - 1) }, 'password_reset', now),
    ).toBe('expired');
  });

  it('lasts 30 minutes for a reset and 7 days for an activation', () => {
    expect(PASSWORD_RESET_TOKEN_TTL_MS).toBe(30 * 60 * 1000);
    expect(ACTIVATION_TOKEN_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

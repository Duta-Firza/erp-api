import { describe, expect, it } from 'vitest';
import { RECENT_SIGN_IN_MS, reauthRequired } from './mfa-reauth';
import { MFA_REQUIRED_COMPANY_ROLES, mfaSetupRequired } from './mfa-requirement';

describe('the requirement rule (OPS-05)', () => {
  it('requires 2FA for company_admin and hr_admin among the company roles', () => {
    expect([...MFA_REQUIRED_COMPANY_ROLES].sort()).toEqual(['company_admin', 'hr_admin']);
  });

  it.each([
    [{ enforced: true, required: true, enabled: false }, true],
    [{ enforced: true, required: true, enabled: true }, false],
    [{ enforced: true, required: false, enabled: false }, false],
    [{ enforced: false, required: true, enabled: false }, false],
  ])('restricts a session only when enforced, required and not on: %o', (state, expected) => {
    expect(mfaSetupRequired(state)).toBe(expected);
  });
});

describe('the recent sign-in rule (OPS-05)', () => {
  const now = new Date('2026-12-08T10:00:00Z');

  it('needs no password within 10 minutes of the sign-in', () => {
    expect(reauthRequired(new Date(now.getTime() - RECENT_SIGN_IN_MS), now)).toBe(false);
    expect(reauthRequired(new Date(now.getTime() - 60_000), now)).toBe(false);
  });

  it('needs the password after 10 minutes, or for an unknown session', () => {
    expect(reauthRequired(new Date(now.getTime() - RECENT_SIGN_IN_MS - 1), now)).toBe(true);
    expect(reauthRequired(undefined, now)).toBe(true);
  });
});

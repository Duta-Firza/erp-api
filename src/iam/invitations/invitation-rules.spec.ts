import { describe, expect, it } from 'vitest';
import { INVITATION_STATUSES } from '../../db/schema';
import {
  accountStatusOf,
  canResend,
  canRevoke,
  effectiveInvitationStatus,
} from './invitation-rules';

const now = new Date('2026-12-02T10:00:00Z');
const later = new Date(now.getTime() + 60_000);
const earlier = new Date(now.getTime() - 60_000);

describe('invitation state machine (IAM-03)', () => {
  it('shows a sent invitation past its expiry as expired', () => {
    expect(effectiveInvitationStatus({ status: 'sent', expiresAt: later }, now)).toBe('sent');
    expect(effectiveInvitationStatus({ status: 'sent', expiresAt: now }, now)).toBe('expired');
    expect(effectiveInvitationStatus({ status: 'sent', expiresAt: earlier }, now)).toBe('expired');
    expect(effectiveInvitationStatus({ status: 'notified', expiresAt: null }, now)).toBe(
      'notified',
    );
    expect(effectiveInvitationStatus({ status: 'revoked', expiresAt: earlier }, now)).toBe(
      'revoked',
    );
  });

  it('resends pending or expired invitations, and revokes pending ones only', () => {
    expect(INVITATION_STATUSES.filter(canResend)).toEqual(['sent', 'expired']);
    expect(INVITATION_STATUSES.filter(canRevoke)).toEqual(['sent']);
  });
});

const withPassword = { passwordSet: true, disabled: false };
const noPassword = { passwordSet: false, disabled: false };

describe('account status (IAM-03 clarification)', () => {
  it('is disabled for a disabled account, whatever else is true (IAM-04)', () => {
    for (const passwordSet of [true, false]) {
      const account = { passwordSet, disabled: true };
      expect(accountStatusOf(account, undefined, now)).toBe('disabled');
      expect(accountStatusOf(account, { status: 'sent', expiresAt: later }, now)).toBe('disabled');
    }
  });

  it('is active whenever the user has a password', () => {
    expect(accountStatusOf(withPassword, undefined, now)).toBe('active');
    expect(accountStatusOf(withPassword, { status: 'sent', expiresAt: later }, now)).toBe('active');
  });

  it('follows the latest invitation otherwise', () => {
    expect(accountStatusOf(noPassword, undefined, now)).toBe('not_invited');
    expect(accountStatusOf(noPassword, { status: 'sent', expiresAt: later }, now)).toBe('invited');
    expect(accountStatusOf(noPassword, { status: 'sent', expiresAt: earlier }, now)).toBe(
      'expired',
    );
    expect(accountStatusOf(noPassword, { status: 'expired', expiresAt: earlier }, now)).toBe(
      'expired',
    );
    expect(accountStatusOf(noPassword, { status: 'revoked', expiresAt: later }, now)).toBe(
      'not_invited',
    );
  });
});

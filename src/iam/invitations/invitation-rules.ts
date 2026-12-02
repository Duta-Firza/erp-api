import type { InvitationStatus } from '../../db/schema';

/** Account status on the employee list and detail (IAM-03, PPL-01; `disabled` from IAM-04). */
export const ACCOUNT_STATUSES = [
  'not_invited',
  'invited',
  'expired',
  'active',
  'disabled',
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** Why one person of a bulk invitation was skipped (IAM-03 clarification). */
export const INVITATION_SKIP_REASONS = [
  'not_member',
  'account_disabled',
  'already_invited',
  'rate_limited',
] as const;
export type InvitationSkipReason = (typeof INVITATION_SKIP_REASONS)[number];

export interface InvitationState {
  readonly status: InvitationStatus;
  readonly expiresAt: Date | null;
}

/**
 * The status as people see it: a `sent` invitation past its expiry is `expired`, even before the
 * daily job marks it.
 */
export function effectiveInvitationStatus(
  invitation: InvitationState,
  now: Date,
): InvitationStatus {
  if (
    invitation.status === 'sent' &&
    invitation.expiresAt !== null &&
    invitation.expiresAt.getTime() <= now.getTime()
  ) {
    return 'expired';
  }
  return invitation.status;
}

/**
 * IAM-03 clarification, in this order: `disabled` when the account is disabled (IAM-04, it wins
 * over every other value); `active` when the user has a password; `invited` when the latest
 * invitation in the company is `sent` and not expired; `expired` when it is expired; `not_invited`
 * otherwise (also after a revoke).
 */
export function accountStatusOf(
  account: { readonly passwordSet: boolean; readonly disabled: boolean },
  latest: InvitationState | undefined,
  now: Date,
): AccountStatus {
  if (account.disabled) {
    return 'disabled';
  }
  if (account.passwordSet) {
    return 'active';
  }
  const status = latest === undefined ? undefined : effectiveInvitationStatus(latest, now);
  if (status === 'sent') {
    return 'invited';
  }
  return status === 'expired' ? 'expired' : 'not_invited';
}

/** A resend replaces the link of a pending or expired invitation. */
export function canResend(effectiveStatus: InvitationStatus): boolean {
  return effectiveStatus === 'sent' || effectiveStatus === 'expired';
}

/** Only a pending invitation can be revoked. */
export function canRevoke(effectiveStatus: InvitationStatus): boolean {
  return effectiveStatus === 'sent';
}

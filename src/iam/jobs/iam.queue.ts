/** Queue for identity and access housekeeping. */
export const IAM_QUEUE = 'iam';

export const IamJob = {
  /** Daily: deletes sessions that ended more than 30 days ago (IAM-01). */
  PurgeSessions: 'iam.sessions.purge',
  /**
   * One password reset request (IAM-02): looks the email up, issues a token and queues the email.
   * Done in the worker so the API answers `202` in the same time whether or not the account exists.
   */
  RequestPasswordReset: 'iam.password_reset.request',
  /** Daily: marks pending invitations whose activation link expired as `expired` (IAM-03). */
  ExpireInvitations: 'iam.invitations.expire',
  /** Daily: deletes account tokens used, revoked or expired more than 30 days ago (IAM-02/03). */
  PurgeTokens: 'iam.tokens.purge',
} as const;

/** Job data of {@link IamJob.RequestPasswordReset}: the input and the request it came from. */
export interface PasswordResetRequestData {
  readonly email: string;
  readonly ip: string | null;
  readonly requestId: string | null;
  readonly userAgent: string | null;
}

export const PASSWORD_RESET_REQUEST_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 10_000 },
  // The data holds the typed email address: keep no history of it.
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

export type PasswordResetRequestOutcome = 'sent' | 'no_account' | 'user_disabled';

/** 03:00 every day, Jakarta time. */
export const PURGE_SESSIONS_SCHEDULE = { pattern: '0 3 * * *', tz: 'Asia/Jakarta' } as const;

/** 03:15 every day, Jakarta time, after the session purge. */
export const PURGE_TOKENS_SCHEDULE = { pattern: '15 3 * * *', tz: 'Asia/Jakarta' } as const;

export interface PurgeTokensResult {
  readonly deleted: number;
}

/** 01:00 every day, Jakarta time. Expiry is an instant, so one run covers every timezone. */
export const EXPIRE_INVITATIONS_SCHEDULE = { pattern: '0 1 * * *', tz: 'Asia/Jakarta' } as const;

export interface ExpireInvitationsResult {
  readonly companies: number;
  readonly expired: number;
}

export interface PurgeSessionsResult {
  readonly deleted: number;
}

export interface PasswordResetRequestResult {
  readonly outcome: PasswordResetRequestOutcome;
}

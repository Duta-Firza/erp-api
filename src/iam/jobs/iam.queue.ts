/** Queue for identity and access housekeeping. */
export const IAM_QUEUE = 'iam';

export const IamJob = {
  /** Daily: deletes sessions that ended more than 30 days ago (IAM-01). */
  PurgeSessions: 'iam.sessions.purge',
} as const;

/** 03:00 every day, Jakarta time. */
export const PURGE_SESSIONS_SCHEDULE = { pattern: '0 3 * * *', tz: 'Asia/Jakarta' } as const;

export interface PurgeSessionsResult {
  readonly deleted: number;
}

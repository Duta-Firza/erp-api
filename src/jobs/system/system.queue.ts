/** Queue for platform housekeeping jobs. */
export const SYSTEM_QUEUE = 'system';

export const SystemJob = {
  /** No-op round trip, used to check that a worker is consuming the queue. */
  Ping: 'ping',
  /** OPS-06: deletes feedback resolved more than 12 months ago (daily). */
  FeedbackPurge: 'platform.feedback.purge',
} as const;

/** `platform.feedback.purge`: daily at 04:00 WIB. */
export const FEEDBACK_PURGE_SCHEDULE = { pattern: '0 4 * * *', tz: 'Asia/Jakarta' } as const;

export interface PingResult {
  readonly pong: true;
  readonly processedAt: string;
}

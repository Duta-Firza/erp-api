const DAY_MS = 24 * 60 * 60 * 1000;

/** At most one `last_seen_at` / `expires_at` write per session in this interval (IAM-01). */
export const SLIDE_THROTTLE_MS = 5 * 60 * 1000;

export interface SessionLifetime {
  /** Idle timeout: a session ends after this long without a request. */
  readonly idleMs: number;
  /** Maximum lifetime, counted from login. */
  readonly maxMs: number;
}

export interface SessionTimes {
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export function sessionLifetime(settings: {
  SESSION_IDLE_DAYS: number;
  SESSION_MAX_DAYS: number;
}): SessionLifetime {
  return { idleMs: settings.SESSION_IDLE_DAYS * DAY_MS, maxMs: settings.SESSION_MAX_DAYS * DAY_MS };
}

/** Expiry of a new session created at `now`. */
export function initialSessionTimes(
  now: Date,
  lifetime: SessionLifetime,
): SessionTimes & { createdAt: Date } {
  const absoluteExpiresAt = new Date(now.getTime() + lifetime.maxMs);
  return {
    createdAt: now,
    lastSeenAt: now,
    expiresAt: earliest(new Date(now.getTime() + lifetime.idleMs), absoluteExpiresAt),
    absoluteExpiresAt,
  };
}

export function isSessionExpired(times: SessionTimes, now: Date): boolean {
  return now >= times.expiresAt || now >= times.absoluteExpiresAt;
}

/**
 * The new `last_seen_at` and `expires_at` after activity at `now`, or `null` when the last write was
 * less than {@link SLIDE_THROTTLE_MS} ago. Expiry slides to `now + idle`, never past the absolute
 * maximum.
 */
export function slideSession(
  times: SessionTimes,
  now: Date,
  lifetime: SessionLifetime,
  throttleMs: number = SLIDE_THROTTLE_MS,
): { lastSeenAt: Date; expiresAt: Date } | null {
  if (now.getTime() - times.lastSeenAt.getTime() < throttleMs) {
    return null;
  }
  return {
    lastSeenAt: now,
    expiresAt: earliest(new Date(now.getTime() + lifetime.idleMs), times.absoluteExpiresAt),
  };
}

function earliest(a: Date, b: Date): Date {
  return a <= b ? a : b;
}

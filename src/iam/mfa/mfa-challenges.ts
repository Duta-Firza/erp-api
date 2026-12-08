import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { REDIS } from '../../redis/redis.module';

const KEY_PREFIX = 'erp:mfa';

/** A sign-in waits this long for its second factor (OPS-05). */
export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
/** Wrong codes on one challenge before it ends. */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

/** Name of the challenge cookie, scoped to `/api/v1/auth/mfa`. */
export const MFA_CHALLENGE_COOKIE = 'erp_mfa';

export interface MfaChallenge {
  readonly userId: string;
  readonly attempts: number;
}

/** Thrown when Redis cannot answer. The second factor then fails closed with `503`. */
export class MfaChallengeUnavailableError extends Error {
  override readonly name = 'MfaChallengeUnavailableError';
}

/** Adds one attempt to a challenge that still exists, or answers -1 (it expired meanwhile). */
const RECORD_ATTEMPT = `
if redis.call('exists', KEYS[1]) == 1 then
  return redis.call('hincrby', KEYS[1], 'attempts', 1)
end
return -1`;

/**
 * Sign-ins waiting for their second factor, and the second factor's per-user lock, in Redis
 * (OPS-05, ADR 0016):
 *
 * - a challenge is a random 256-bit token (the `erp_mfa` cookie), stored only as its SHA-256 under
 *   `erp:mfa:challenge:<sha256>` with the user and its wrong attempts, for 5 minutes;
 * - `LOGIN_MAX_FAILURES_PER_EMAIL` wrong codes for one user within `LOGIN_FAILURE_WINDOW_MINUTES`
 *   lock the second factor for `LOGIN_LOCKOUT_MINUTES` (`erp:mfa:user:<id>:failures`, `…:lock`),
 *   the settings of the login limiter.
 *
 * Every method throws {@link MfaChallengeUnavailableError} when Redis is down.
 */
@Injectable()
export class MfaChallenges {
  private readonly logger = new Logger(MfaChallenges.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** Starts a challenge for a user whose password was right. */
  async create(
    userId: string,
    now: Date = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const key = challengeKey(token);
    await this.run(async () => {
      const results = await this.redis
        .multi()
        .hset(key, { userId, attempts: '0' })
        .expire(key, MFA_CHALLENGE_TTL_SECONDS)
        .exec();
      assertReplies(results);
    });
    return { token, expiresAt: new Date(now.getTime() + MFA_CHALLENGE_TTL_SECONDS * 1000) };
  }

  /** The challenge of a cookie token, or `null` when it is unknown, expired or used up. */
  async find(token: string): Promise<MfaChallenge | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return null;
    }
    const fields = await this.run(() => this.redis.hgetall(challengeKey(token)));
    const userId = fields.userId;
    if (userId === undefined || userId === '') {
      return null;
    }
    return { userId, attempts: Number(fields.attempts ?? 0) };
  }

  /** Counts a wrong code on the challenge and returns its attempts so far (0 when it is gone). */
  async recordAttempt(token: string): Promise<number> {
    const result = await this.run(() => this.redis.eval(RECORD_ATTEMPT, 1, challengeKey(token)));
    const attempts = Number(result);
    return attempts < 0 ? MFA_CHALLENGE_MAX_ATTEMPTS : attempts;
  }

  /** Ends a challenge: used, used up, or replaced. */
  async end(token: string): Promise<void> {
    await this.run(() => this.redis.del(challengeKey(token)));
  }

  /** Seconds left on the user's second-factor lock, or 0. */
  async lockedFor(userId: string): Promise<number> {
    const ttl = await this.run(() => this.redis.ttl(lockKey(userId)));
    return Math.max(ttl, 0);
  }

  /** Counts a wrong code for the user. `locked` is true when this failure started the lock. */
  async recordUserFailure(userId: string): Promise<{ locked: boolean }> {
    const windowSeconds = this.env.LOGIN_FAILURE_WINDOW_MINUTES * 60;
    return this.run(async () => {
      const results = await this.redis
        .multi()
        .incr(failuresKey(userId))
        .expire(failuresKey(userId), windowSeconds, 'NX')
        .exec();
      const [failures] = assertReplies(results);
      if (Number(failures) < this.env.LOGIN_MAX_FAILURES_PER_EMAIL) {
        return { locked: false };
      }
      const set = await this.redis.set(
        lockKey(userId),
        '1',
        'EX',
        this.env.LOGIN_LOCKOUT_MINUTES * 60,
        'NX',
      );
      // Counting starts again once the lock expires.
      await this.redis.del(failuresKey(userId));
      return { locked: set === 'OK' };
    });
  }

  /** A correct second factor resets the user's failure count. */
  async resetUserFailures(userId: string): Promise<void> {
    await this.run(() => this.redis.del(failuresKey(userId)));
  }

  /** Clears the user's failures and lock (an admin reset of their 2FA). */
  async clearUser(userId: string): Promise<void> {
    await this.run(() => this.redis.del(failuresKey(userId), lockKey(userId)));
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.logger.error(
        `MFA challenge store unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new MfaChallengeUnavailableError('Redis is unavailable', { cause: error });
    }
  }
}

/** The replies of a MULTI, throwing the first command error (or a null result: aborted). */
function assertReplies(results: [error: Error | null, result: unknown][] | null): unknown[] {
  if (results === null) {
    throw new Error('Redis transaction was aborted');
  }
  return results.map(([error, result]) => {
    if (error) {
      throw error;
    }
    return result;
  });
}

function challengeKey(token: string): string {
  return `${KEY_PREFIX}:challenge:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function failuresKey(userId: string): string {
  return `${KEY_PREFIX}:user:${userId}:failures`;
}

function lockKey(userId: string): string {
  return `${KEY_PREFIX}:user:${userId}:lock`;
}

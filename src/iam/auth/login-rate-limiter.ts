import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { REDIS } from '../../redis/redis.module';

const KEY_PREFIX = 'erp:login';

export type LoginBlock = { readonly retryAfterSeconds: number } | null;

/** Thrown when Redis cannot answer. Login then fails closed (IAM-01). */
export class RateLimiterUnavailableError extends Error {
  override readonly name = 'RateLimiterUnavailableError';
}

/**
 * Login rate limits in Redis (IAM-01), keyed by a hash of the normalized email and by IP:
 *
 * - `LOGIN_MAX_FAILURES_PER_EMAIL` failures for one email within the window lock that email for
 *   `LOGIN_LOCKOUT_MINUTES`, whether or not the account exists. A successful login resets the count.
 * - `LOGIN_MAX_FAILURES_PER_IP` failures from one IP within the window block the IP for the rest of
 *   the window.
 *
 * Wrong second factors at sign-in (OPS-05) count toward the IP limit too (`recordIpFailure`).
 *
 * Every method throws {@link RateLimiterUnavailableError} when Redis is down.
 */
@Injectable()
export class LoginRateLimiter {
  private readonly logger = new Logger(LoginRateLimiter.name);
  private readonly windowSeconds: number;
  private readonly lockoutSeconds: number;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {
    this.windowSeconds = env.LOGIN_FAILURE_WINDOW_MINUTES * 60;
    this.lockoutSeconds = env.LOGIN_LOCKOUT_MINUTES * 60;
  }

  /** How long a locked email stays locked, in minutes (`LOGIN_LOCKOUT_MINUTES`). */
  get lockoutMinutes(): number {
    return this.env.LOGIN_LOCKOUT_MINUTES;
  }

  /** The block in force for this IP, if any (the second sign-in step, OPS-05). */
  async checkIp(ip: string): Promise<LoginBlock> {
    const [ipFailures, ipTtl] = await this.run(async () =>
      replies(await this.redis.multi().get(ipKey(ip)).ttl(ipKey(ip)).exec()),
    );
    if (Number(ipFailures ?? 0) >= this.env.LOGIN_MAX_FAILURES_PER_IP) {
      return { retryAfterSeconds: typeof ipTtl === 'number' && ipTtl > 0 ? ipTtl : 1 };
    }
    return null;
  }

  /** Counts a failure toward the IP limit only: a wrong second factor (OPS-05). */
  async recordIpFailure(ip: string): Promise<void> {
    await this.run(async () => {
      replies(
        await this.redis.multi().incr(ipKey(ip)).expire(ipKey(ip), this.windowSeconds, 'NX').exec(),
      );
    });
  }

  /** The block in force for this email or IP, if any. */
  async check(emailKey: string, ip: string): Promise<LoginBlock> {
    const [lockTtl, ipFailures, ipTtl] = await this.run(async () =>
      replies(await this.redis.multi().ttl(lockKey(emailKey)).get(ipKey(ip)).ttl(ipKey(ip)).exec()),
    );
    if (typeof lockTtl === 'number' && lockTtl > 0) {
      return { retryAfterSeconds: lockTtl };
    }
    if (Number(ipFailures ?? 0) >= this.env.LOGIN_MAX_FAILURES_PER_IP) {
      return { retryAfterSeconds: typeof ipTtl === 'number' && ipTtl > 0 ? ipTtl : 1 };
    }
    return null;
  }

  /** Counts a failure. `emailLocked` is true when this failure started the email lock. */
  async recordFailure(emailKey: string, ip: string): Promise<{ emailLocked: boolean }> {
    return this.run(async () => {
      const [emailFailures] = replies(
        await this.redis
          .multi()
          .incr(failuresKey(emailKey))
          .expire(failuresKey(emailKey), this.windowSeconds, 'NX')
          .incr(ipKey(ip))
          .expire(ipKey(ip), this.windowSeconds, 'NX')
          .exec(),
      );
      if (Number(emailFailures) < this.env.LOGIN_MAX_FAILURES_PER_EMAIL) {
        return { emailLocked: false };
      }
      const locked = await this.redis.set(lockKey(emailKey), '1', 'EX', this.lockoutSeconds, 'NX');
      // Counting starts again once the lock expires.
      await this.redis.del(failuresKey(emailKey));
      return { emailLocked: locked === 'OK' };
    });
  }

  /** A successful login resets the email's failure count. */
  async reset(emailKey: string): Promise<void> {
    await this.run(() => this.redis.del(failuresKey(emailKey)));
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.logger.error(
        `Login rate limiter unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new RateLimiterUnavailableError('Redis is unavailable', { cause: error });
    }
  }
}

/** The replies of a MULTI, throwing the first command error (or a null result: aborted). */
function replies(results: [error: Error | null, result: unknown][] | null): unknown[] {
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

function failuresKey(emailKey: string): string {
  return `${KEY_PREFIX}:email:${emailKey}:failures`;
}

function lockKey(emailKey: string): string {
  return `${KEY_PREFIX}:email:${emailKey}:lock`;
}

function ipKey(ip: string): string {
  return `${KEY_PREFIX}:ip:${ip}:failures`;
}

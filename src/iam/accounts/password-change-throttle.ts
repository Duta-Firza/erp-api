import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ProblemException } from '../../common/problem/problem.exception';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { DbContext } from '../../db/db-context';
import { AuditService } from '../../platform/audit/audit.service';
import { REDIS } from '../../redis/redis.module';

const KEY_PREFIX = 'erp:password-change';

class ThrottleUnavailableError extends Error {
  override readonly name = 'ThrottleUnavailableError';
}

/**
 * Wrong current passwords on `POST /me/password` (IAM-02 hardening), with the login throttle's
 * Redis pattern and settings, keyed by user ID: `LOGIN_MAX_FAILURES_PER_EMAIL` failures within
 * `LOGIN_FAILURE_WINDOW_MINUTES` lock password changes for `LOGIN_LOCKOUT_MINUTES` (`429
 * TOO_MANY_ATTEMPTS` with `Retry-After`). A successful change resets the count. Without Redis it
 * fails closed with `503`. Each failure is logged; the start of a lock is audited as
 * `user · password_change_locked`.
 */
@Injectable()
export class PasswordChangeThrottle {
  private readonly logger = new Logger(PasswordChangeThrottle.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_ENV) private readonly env: AppEnv,
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  /** Runs `change` unless the user's password changes are locked, counting a wrong password. */
  async guard<T>(userId: string, change: () => Promise<T>): Promise<T> {
    const lockTtl = await this.run(() => this.redis.ttl(lockKey(userId)));
    if (lockTtl > 0) {
      throw new ProblemException({
        status: 429,
        code: 'TOO_MANY_ATTEMPTS',
        detail: 'Too many wrong passwords. Try again later.',
        headers: { 'retry-after': String(lockTtl) },
      });
    }
    let result: T;
    try {
      result = await change();
    } catch (error) {
      if (error instanceof ProblemException && error.problem.code === 'CURRENT_PASSWORD_INVALID') {
        await this.recordFailure(userId);
      }
      throw error;
    }
    try {
      await this.redis.del(failuresKey(userId));
    } catch (error) {
      // The password is changed; a stale count only expires with its window.
      this.logger.warn(
        `Could not reset the password change failures of user ${userId}: ${message(error)}`,
      );
    }
    return result;
  }

  private async recordFailure(userId: string): Promise<void> {
    const windowSeconds = this.env.LOGIN_FAILURE_WINDOW_MINUTES * 60;
    const lockoutSeconds = this.env.LOGIN_LOCKOUT_MINUTES * 60;
    const locked = await this.run(async () => {
      const results = await this.redis
        .multi()
        .incr(failuresKey(userId))
        .expire(failuresKey(userId), windowSeconds, 'NX')
        .exec();
      const [incr] = results ?? [];
      if (incr === undefined || incr[0] !== null) {
        throw incr?.[0] ?? new Error('Redis transaction was aborted');
      }
      if (Number(incr[1]) < this.env.LOGIN_MAX_FAILURES_PER_EMAIL) {
        return false;
      }
      const set = await this.redis.set(lockKey(userId), '1', 'EX', lockoutSeconds, 'NX');
      // Counting starts again once the lock expires.
      await this.redis.del(failuresKey(userId));
      return set === 'OK';
    });
    this.logger.warn(`Wrong current password for user ${userId}${locked ? ' (locked)' : ''}`);
    if (locked) {
      await this.db.transaction(() =>
        this.audit.record({
          entityType: 'user',
          entityId: userId,
          action: 'password_change_locked',
          companyId: null,
          metadata: { lockoutMinutes: this.env.LOGIN_LOCKOUT_MINUTES },
        }),
      );
    }
  }

  /** Redis errors fail closed: `503 SERVICE_UNAVAILABLE`. */
  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.logger.error(`Password change throttle unavailable: ${message(error)}`);
      throw new ProblemException({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        detail: 'Changing the password is temporarily unavailable. Try again later.',
        cause: new ThrottleUnavailableError('Redis is unavailable', { cause: error }),
      });
    }
  }
}

function failuresKey(userId: string): string {
  return `${KEY_PREFIX}:user:${userId}:failures`;
}

function lockKey(userId: string): string {
  return `${KEY_PREFIX}:user:${userId}:lock`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

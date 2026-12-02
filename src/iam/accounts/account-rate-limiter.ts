import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../../redis/redis.module';
import { RateLimiterUnavailableError } from '../auth/login-rate-limiter';

export interface RateCount {
  readonly over: boolean;
  /** Seconds until the counter's window ends. */
  readonly retryAfterSeconds: number;
}

export interface RateCounter {
  /** Redis key, under `erp:`. */
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

/**
 * Fixed-window counters in Redis for account emails (IAM-02 reset requests, IAM-03 invitations),
 * the same pattern as the login throttle. Throws {@link RateLimiterUnavailableError} when Redis is
 * down, so callers fail closed.
 */
@Injectable()
export class AccountRateLimiter {
  private readonly logger = new Logger(AccountRateLimiter.name);

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /**
   * Counts one event on every counter and returns, per counter, whether it is now over its limit and
   * when its window ends.
   */
  async hit(counters: readonly RateCounter[]): Promise<RateCount[]> {
    const replies = await this.run(async () => {
      let multi = this.redis.multi();
      for (const counter of counters) {
        multi = multi
          .incr(counter.key)
          .expire(counter.key, counter.windowSeconds, 'NX')
          .ttl(counter.key);
      }
      const results = await multi.exec();
      if (results === null) {
        throw new Error('Redis transaction was aborted');
      }
      return results.map(([error, value]) => {
        if (error) {
          throw error;
        }
        return Number(value);
      });
    });
    return counters.map((counter, index) => {
      const count = replies[index * 3] ?? 0;
      const ttl = replies[index * 3 + 2] ?? counter.windowSeconds;
      return { over: count > counter.limit, retryAfterSeconds: ttl > 0 ? ttl : 1 };
    });
  }

  /** Takes back one counted event, for an attempt that was refused or did not happen. */
  async undo(key: string): Promise<void> {
    await this.run(() => this.redis.decr(key));
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      this.logger.error(
        `Account rate limiter unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new RateLimiterUnavailableError('Redis is unavailable', { cause: error });
    }
  }
}

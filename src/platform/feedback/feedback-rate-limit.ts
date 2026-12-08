import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ProblemException } from '../../common/problem/problem.exception';
import { REDIS } from '../../redis/redis.module';

/** At most 5 items an hour and 20 a day per user (OPS-06). */
export const FEEDBACK_PER_HOUR = 5;
export const FEEDBACK_PER_DAY = 20;

const WINDOWS = [
  { suffix: 'hour', seconds: 3600, limit: FEEDBACK_PER_HOUR },
  { suffix: 'day', seconds: 24 * 3600, limit: FEEDBACK_PER_DAY },
] as const;

const keyOf = (userId: string, suffix: string) => `erp:feedback:user:${userId}:${suffix}`;

/**
 * The submission counters in Redis (`erp:feedback:user:<id>:hour` and `…:day`), fixed windows
 * from the first item. A submission is counted first and given back when it is refused or fails.
 * Without Redis it fails closed with `503`.
 */
@Injectable()
export class FeedbackRateLimit {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Counts one submission, or answers `429 RATE_LIMITED` with `Retry-After`. */
  async consume(userId: string): Promise<void> {
    const counts: { used: number; ttl: number }[] = [];
    try {
      const transaction = this.redis.multi();
      for (const window of WINDOWS) {
        const key = keyOf(userId, window.suffix);
        transaction.incr(key).expire(key, window.seconds, 'NX').ttl(key);
      }
      const results = (await transaction.exec()) ?? [];
      for (let index = 0; index < WINDOWS.length; index++) {
        const incr = results[index * 3];
        const ttl = results[index * 3 + 2];
        if (incr === undefined || ttl === undefined || incr[0] !== null || ttl[0] !== null) {
          throw new Error('Redis transaction failed');
        }
        counts.push({ used: Number(incr[1]), ttl: Number(ttl[1]) });
      }
    } catch {
      throw new ProblemException({
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        detail: 'Feedback cannot be sent right now. Try again later.',
      });
    }
    const exceeded = WINDOWS.flatMap((window, index) => {
      const count = counts[index];
      return count !== undefined && count.used > window.limit ? [count.ttl] : [];
    });
    if (exceeded.length > 0) {
      await this.release(userId);
      throw new ProblemException({
        status: 429,
        code: 'RATE_LIMITED',
        detail: `At most ${FEEDBACK_PER_HOUR} feedback items an hour and ${FEEDBACK_PER_DAY} a day.`,
        headers: { 'retry-after': String(Math.max(1, ...exceeded)) },
      });
    }
  }

  /** Gives a counted submission back (refused, or not stored). */
  async release(userId: string): Promise<void> {
    try {
      const transaction = this.redis.multi();
      for (const window of WINDOWS) {
        transaction.decr(keyOf(userId, window.suffix));
      }
      await transaction.exec();
    } catch {
      // The windows expire on their own.
    }
  }
}

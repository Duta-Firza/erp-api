import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import { FEEDBACK_PER_DAY, FEEDBACK_PER_HOUR, FeedbackRateLimit } from './feedback-rate-limit';

/** Just enough of ioredis's MULTI for the limiter: INCR, EXPIRE NX, TTL and DECR. */
function fakeRedis(options: { failing?: boolean } = {}) {
  const values = new Map<string, number>();
  const ttls = new Map<string, number>();
  const redis = {
    multi() {
      const steps: (() => [null, number])[] = [];
      const chain = {
        incr(key: string) {
          steps.push(() => {
            values.set(key, (values.get(key) ?? 0) + 1);
            return [null, values.get(key) ?? 0];
          });
          return chain;
        },
        decr(key: string) {
          steps.push(() => {
            values.set(key, (values.get(key) ?? 0) - 1);
            return [null, values.get(key) ?? 0];
          });
          return chain;
        },
        expire(key: string, seconds: number) {
          steps.push(() => {
            if (!ttls.has(key)) {
              ttls.set(key, seconds);
            }
            return [null, 1];
          });
          return chain;
        },
        ttl(key: string) {
          steps.push(() => [null, ttls.get(key) ?? -1]);
          return chain;
        },
        async exec() {
          if (options.failing) {
            throw new Error('Connection is closed');
          }
          return steps.map((step) => step());
        },
      };
      return chain;
    },
  };
  return { redis: redis as unknown as Redis, values };
}

const USER = '0193a5f0-0000-7000-8000-000000000001';

async function problemOf(run: Promise<unknown>): Promise<ProblemException['problem']> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ProblemException) {
      return error.problem;
    }
    throw error;
  }
  throw new Error('expected a problem');
}

describe('FeedbackRateLimit', () => {
  it('allows 5 an hour, then answers 429 with the hour window as Retry-After', async () => {
    const { redis, values } = fakeRedis();
    const limit = new FeedbackRateLimit(redis);
    for (let index = 0; index < FEEDBACK_PER_HOUR; index++) {
      await limit.consume(USER);
    }
    expect(await problemOf(limit.consume(USER))).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      headers: { 'retry-after': '3600' },
    });
    // The refused submission was given back.
    expect(values.get(`erp:feedback:user:${USER}:hour`)).toBe(FEEDBACK_PER_HOUR);
  });

  it('allows 20 a day across hours', async () => {
    const { redis, values } = fakeRedis();
    const limit = new FeedbackRateLimit(redis);
    values.set(`erp:feedback:user:${USER}:day`, FEEDBACK_PER_DAY);
    expect(await problemOf(limit.consume(USER))).toMatchObject({
      status: 429,
      headers: { 'retry-after': '86400' },
    });
  });

  it('gives a submission back when it is not stored', async () => {
    const { redis, values } = fakeRedis();
    const limit = new FeedbackRateLimit(redis);
    await limit.consume(USER);
    await limit.release(USER);
    expect(values.get(`erp:feedback:user:${USER}:hour`)).toBe(0);
  });

  it('fails closed with 503 without Redis', async () => {
    const { redis } = fakeRedis({ failing: true });
    expect(await problemOf(new FeedbackRateLimit(redis).consume(USER))).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});

import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { REDIS } from '../redis/redis.module';

/** One field per scheduler ID, holding the last run (OPS-04). */
export const JOB_RUNS_KEY = 'erp:jobs:runs';

export const jobRunSchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  status: z.enum(['running', 'ok', 'failed']),
  durationMs: z.int().min(0).nullable(),
});

export type JobRun = z.infer<typeof jobRunSchema>;

/**
 * The local record of every scheduled job run in Redis (`erp:jobs:runs`), written by the worker
 * with or without Sentry. It feeds the scheduled jobs on "Status sistem".
 */
@Injectable()
export class JobRuns {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async record(schedulerId: string, run: JobRun): Promise<void> {
    await this.redis.hset(JOB_RUNS_KEY, schedulerId, JSON.stringify(run));
  }

  /** The last run of each scheduler. Unreadable entries are skipped. */
  async all(): Promise<Map<string, JobRun>> {
    const raw = await this.redis.hgetall(JOB_RUNS_KEY);
    const runs = new Map<string, JobRun>();
    for (const [schedulerId, value] of Object.entries(raw)) {
      const parsed = jobRunSchema.safeParse(parseJson(value));
      if (parsed.success) {
        runs.set(schedulerId, parsed.data);
      }
    }
    return runs;
  }
}

export function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

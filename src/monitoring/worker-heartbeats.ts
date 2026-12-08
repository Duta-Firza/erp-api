import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { REDIS } from '../redis/redis.module';
import { parseJson } from './job-runs';

/** `erp:worker:heartbeat:<instanceId>`, written every 30 seconds (OPS-04). */
export const HEARTBEAT_KEY_PREFIX = 'erp:worker:heartbeat:';
/** A stopped worker's key expires on its own, so old instances leave "Status sistem". */
export const HEARTBEAT_TTL_SECONDS = 10 * 60;

export const smtpCheckSchema = z.object({
  status: z.enum(['up', 'down']),
  latencyMs: z.int().min(0).nullable(),
  checkedAt: z.iso.datetime(),
});

export const heartbeatSchema = z.object({
  startedAt: z.iso.datetime(),
  at: z.iso.datetime(),
  version: z.string(),
  release: z.string().nullable(),
  queues: z.array(z.string()),
  /** The worker's own SMTP check (the worker sends the mail); null until the first one ran. */
  smtp: smtpCheckSchema.nullable(),
});

export type Heartbeat = z.infer<typeof heartbeatSchema>;
export type SmtpCheck = z.infer<typeof smtpCheckSchema>;

export interface WorkerInstance {
  readonly id: string;
  readonly heartbeat: Heartbeat;
}

/** Reads and writes the worker heartbeats in Redis. */
@Injectable()
export class WorkerHeartbeats {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async write(instanceId: string, heartbeat: Heartbeat): Promise<void> {
    await this.redis.set(
      `${HEARTBEAT_KEY_PREFIX}${instanceId}`,
      JSON.stringify(heartbeat),
      'EX',
      HEARTBEAT_TTL_SECONDS,
    );
  }

  async remove(instanceId: string): Promise<void> {
    await this.redis.del(`${HEARTBEAT_KEY_PREFIX}${instanceId}`);
  }

  /** Every live instance, newest heartbeat first. */
  async list(): Promise<WorkerInstance[]> {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.scan(
        cursor,
        'MATCH',
        `${HEARTBEAT_KEY_PREFIX}*`,
        'COUNT',
        1000,
      );
      keys.push(...batch);
      cursor = next;
    } while (cursor !== '0');
    if (keys.length === 0) {
      return [];
    }
    const values = await this.redis.mget(...keys);
    const instances: WorkerInstance[] = [];
    keys.forEach((key, index) => {
      const value = values[index];
      const parsed = heartbeatSchema.safeParse(value == null ? undefined : parseJson(value));
      if (parsed.success) {
        instances.push({ id: key.slice(HEARTBEAT_KEY_PREFIX.length), heartbeat: parsed.data });
      }
    });
    return instances.sort((a, b) => Date.parse(b.heartbeat.at) - Date.parse(a.heartbeat.at));
  }
}

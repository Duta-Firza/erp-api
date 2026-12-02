import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { REDIS } from '../redis/redis.module';

/** Runs `select 1` on the runtime pool (role erp_app). */
@Injectable()
export class DatabaseHealthIndicator {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async check(): Promise<void> {
    await this.pool.query('select 1');
  }
}

/** Sends `PING` to Redis. */
@Injectable()
export class RedisHealthIndicator {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async check(): Promise<void> {
    const reply = await this.redis.ping();
    if (reply !== 'PONG') {
      throw new Error('Unexpected reply to PING');
    }
  }
}

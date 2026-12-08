import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbContext } from './db-context';
import { instrumentPool } from './instrument-pool';
import * as schema from './schema';
import { DATABASE, PG_POOL } from './tokens';

export { DATABASE, PG_POOL };

export type Database = NodePgDatabase<typeof schema>;

const logger = new Logger('Database');

export function createPool(connectionString: string, applicationName: string): Pool {
  const pool = new Pool({
    connectionString,
    application_name: applicationName,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // Sessions run in UTC whatever the server default is. Local dates are computed in code.
    options: '-c TimeZone=UTC',
  });
  // An idle client can fail (for example when PostgreSQL restarts). Without a listener the
  // process would crash; the pool replaces the client on the next checkout.
  pool.on('error', (error) => logger.warn(`Idle PostgreSQL client error: ${error.message}`));
  return pool;
}

export function createDatabase(pool: Pool): Database {
  return drizzle({ client: pool, schema, casing: 'snake_case' });
}

/**
 * Drizzle on a lazy `pg` pool: no connection is opened until the first query, so the app starts
 * (and `/api/health` answers) even while PostgreSQL is still coming up.
 *
 * Services use {@link DbContext}: it opens transactions in the tenant, self or group context
 * (ADR 0009) and hands out the active transaction. Tenant-scoped queries never run on this pool
 * directly. See the superproject's docs/01-architecture/multi-tenancy.md.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_ENV],
      // OPS-07: every statement is timed, and a slow one is logged without its values.
      useFactory: (env: AppEnv) =>
        instrumentPool(createPool(env.DATABASE_URL, 'erp-api'), {
          thresholdMs: env.SLOW_QUERY_MS,
          logger: new Logger('SlowQuery'),
        }),
    },
    {
      provide: DATABASE,
      inject: [PG_POOL],
      useFactory: (pool: Pool): Database => createDatabase(pool),
    },
    DbContext,
  ],
  exports: [PG_POOL, DATABASE, DbContext],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    if (!this.pool.ended) {
      await this.pool.end();
    }
  }
}

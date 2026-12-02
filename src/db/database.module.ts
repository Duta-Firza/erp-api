import { Global, Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import * as schema from './schema';

/** The runtime `pg` pool. It connects as the runtime role (erp_app), never as the owner. */
export const PG_POOL = Symbol('PG_POOL');
/** The Drizzle database bound to {@link PG_POOL}. */
export const DATABASE = Symbol('DATABASE');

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

/**
 * Drizzle on a lazy `pg` pool: no connection is opened until the first query, so the app starts
 * (and `/api/health` answers) even while PostgreSQL is still coming up.
 *
 * Tenant-scoped queries must run inside the tenant transaction (ORG-03), never on this pool
 * directly. See the superproject's docs/01-architecture/multi-tenancy.md.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_ENV],
      useFactory: (env: AppEnv) => createPool(env.DATABASE_URL, 'erp-api'),
    },
    {
      provide: DATABASE,
      inject: [PG_POOL],
      useFactory: (pool: Pool): Database => drizzle({ client: pool, schema, casing: 'snake_case' }),
    },
  ],
  exports: [PG_POOL, DATABASE],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    if (!this.pool.ended) {
      await this.pool.end();
    }
  }
}

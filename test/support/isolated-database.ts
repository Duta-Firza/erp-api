import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { withClient } from './pg';
import { TEMPLATE_DATABASE } from './template-database';

export interface IsolatedDatabase {
  /** Runtime role erp_app. */
  readonly appUrl: string;
  /** Owner role erp_owner. */
  readonly ownerUrl: string;
  /** Superuser (bypasses RLS): only for inspection such as EXPLAIN and ANALYZE. */
  readonly superuserUrl: string;
  readonly drop: () => Promise<void>;
}

/**
 * Creates a fresh, migrated database for one test file, copied from the template made by the global
 * setup. Use it when a test changes or counts group-wide state that other files would disturb.
 * Database-level grants are not copied with a template, so they are applied again here, exactly as
 * in `createErpRoles()`.
 */
export async function createIsolatedDatabase(): Promise<IsolatedDatabase> {
  const superuserUrl = inject('superuserDatabaseUrl');
  const name = `erp_test_${randomBytes(6).toString('hex')}`;
  await withClient(superuserUrl, async (admin) => {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DATABASE} OWNER erp_owner`);
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${name} TO erp_app`);
  });
  const withDatabase = (url: string) => {
    const parsed = new URL(url);
    parsed.pathname = `/${name}`;
    return parsed.toString();
  };
  return {
    appUrl: withDatabase(inject('databaseUrl')),
    ownerUrl: withDatabase(inject('migrationDatabaseUrl')),
    superuserUrl: withDatabase(superuserUrl),
    drop: () =>
      withClient(superuserUrl, async (admin) => {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      }),
  };
}

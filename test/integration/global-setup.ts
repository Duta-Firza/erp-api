import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';
import { runMigrations } from '../../src/db/migrator';
import { createErpRoles } from '../support/erp-roles';
import { withClient } from '../support/pg';
import { TEMPLATE_DATABASE } from '../support/template-database';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Runtime role erp_app. */
    databaseUrl: string;
    /** Owner role erp_owner. */
    migrationDatabaseUrl: string;
    redisUrl: string;
    /** Superuser connection to the `postgres` database, for creating isolated databases. */
    superuserDatabaseUrl: string;
  }
}

/**
 * Starts PostgreSQL 18 and Redis 8 once for the integration project, creates the ERP roles like the
 * superproject's init script, and applies every migration as the owner. It also copies the migrated
 * database to a template, so test files that change group-wide state (the only Group Super Admin,
 * the group settings, the permission catalog) can work in their own database
 * (`createIsolatedDatabase()`).
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:18-alpine')
      .withUsername('postgres')
      .withPassword('postgres')
      .withDatabase('postgres')
      .start(),
    new RedisContainer('redis:8-alpine').start(),
  ]);

  const roles = { database: 'erp', ownerPassword: 'erp_owner_test', appPassword: 'erp_app_test' };
  await createErpRoles(postgres.getConnectionUri(), roles);

  const urlFor = (user: string, password: string) =>
    `postgres://${user}:${password}@${postgres.getHost()}:${postgres.getPort()}/${roles.database}`;
  const migrationDatabaseUrl = urlFor('erp_owner', roles.ownerPassword);
  await runMigrations(migrationDatabaseUrl);
  await withClient(postgres.getConnectionUri(), (admin) =>
    admin.query(`CREATE DATABASE ${TEMPLATE_DATABASE} TEMPLATE ${roles.database} OWNER erp_owner`),
  );

  project.provide('databaseUrl', urlFor('erp_app', roles.appPassword));
  project.provide('migrationDatabaseUrl', migrationDatabaseUrl);
  project.provide('redisUrl', redis.getConnectionUrl());
  project.provide('superuserDatabaseUrl', postgres.getConnectionUri());

  return async () => {
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';
import { runMigrations } from '../../src/db/migrator';
import { createErpRoles } from '../support/erp-roles';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Runtime role erp_app. */
    databaseUrl: string;
    /** Owner role erp_owner. */
    migrationDatabaseUrl: string;
    redisUrl: string;
  }
}

/**
 * Starts PostgreSQL 18 and Redis 8 once for the integration project, creates the ERP roles like the
 * superproject's init script, and applies every migration as the owner.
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

  project.provide('databaseUrl', urlFor('erp_app', roles.appPassword));
  project.provide('migrationDatabaseUrl', migrationDatabaseUrl);
  project.provide('redisUrl', redis.getConnectionUrl());

  return async () => {
    await Promise.all([postgres.stop(), redis.stop()]);
  };
}

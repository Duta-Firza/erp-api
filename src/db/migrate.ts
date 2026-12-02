import { pino } from 'pino';
import { migrationEnvSchema } from '../config/env';
import { loadEnvOrExit } from '../config/load-env';
import { basePinoOptions } from '../logging/logger.options';
import { runMigrations } from './migrator';

/**
 * `pnpm db:migrate` (or `node dist/db/migrate.js` in a container): applies pending migrations with
 * DATABASE_MIGRATION_URL, which must use the owner role (erp_owner).
 */
async function main(): Promise<void> {
  const env = loadEnvOrExit(migrationEnvSchema);
  const logger = pino(basePinoOptions(env, 'erp-migrate'));
  const startedAt = performance.now();
  try {
    await runMigrations(env.DATABASE_MIGRATION_URL);
    logger.info({ durationMs: Math.round(performance.now() - startedAt) }, 'Migrations applied');
  } catch (error) {
    logger.error({ err: error }, 'Migration failed');
    process.exitCode = 1;
  }
}

void main();

import { existsSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';

// drizzle-kit only needs a database connection for commands such as `check` or `studio`.
// `pnpm db:generate` works offline. Migrations are applied by `pnpm db:migrate`, not by drizzle-kit.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './migrations',
  casing: 'snake_case',
  strict: true,
  verbose: true,
  migrations: {
    schema: 'drizzle',
    table: '__drizzle_migrations',
  },
  dbCredentials: {
    url: process.env.DATABASE_MIGRATION_URL ?? '',
  },
});

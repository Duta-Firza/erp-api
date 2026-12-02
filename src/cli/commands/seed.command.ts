import type { INestApplicationContext } from '@nestjs/common';
import type { AppEnv } from '../../config/env';
import { CliError, type CliIo } from '../cli-io';
import { runBootstrap } from './bootstrap.command';

/** Password of every seeded user. Development data only: `db:seed` refuses to run in production. */
export const SEED_PASSWORD = 'dev-seed-password';

export const SEED_SUPER_ADMIN = { email: 'admin@example.test', name: 'Group Super Admin' } as const;

/**
 * `pnpm cli db:seed` (ORG-01, ORG-02): development and staging demo data. Idempotent: existing rows
 * are left as they are. Refuses to run when `NODE_ENV=production`.
 */
export async function runSeed(
  app: INestApplicationContext,
  env: Pick<AppEnv, 'NODE_ENV'>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  if (env.NODE_ENV === 'production') {
    throw new CliError('db:seed creates demo data and refuses to run when NODE_ENV=production.');
  }
  const seedIo: CliIo = { out: io.out, readNewPassword: async () => SEED_PASSWORD };
  const result = await runBootstrap(app, SEED_SUPER_ADMIN, seedIo);
  io.out(
    result.userCreated
      ? `Seeded the group and ${SEED_SUPER_ADMIN.email} (Group Super Admin).`
      : `${SEED_SUPER_ADMIN.email} already exists.`,
  );
  io.out(`Seeded users sign in with the password "${SEED_PASSWORD}".`);
}

import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import type { AppEnv } from '../../config/env';
import { DbContext } from '../../db/db-context';
import type { CompanyRow, Timezone } from '../../db/schema';
import { DEVELOPMENT_TOTP_SECRET, MfaService } from '../../iam/mfa/mfa.service';
import { PasswordHasher } from '../../iam/passwords/password-hasher';
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { GroupSettingsService } from '../../org/group-settings/group-settings.service';
import { CliError, type CliIo } from '../cli-io';
import { runBootstrap } from './bootstrap.command';
import { seedApprovals } from './seed-approvals';
import { seedAttendance } from './seed-attendance';
import { seedCorrections } from './seed-corrections';
import { seedLeave } from './seed-leave';
import { seedNotifications } from './seed-notifications';
import { seedPeople } from './seed-people';

/** Password of every seeded user. Development data only: `db:seed` refuses to run in production. */
export const SEED_PASSWORD = 'dev-seed-password';

export const SEED_SUPER_ADMIN = { email: 'admin@example.test', name: 'Group Super Admin' } as const;

/** Company Admin of DF18 who also holds the HR Admin role in DF (ORG-02). */
export const SEED_COMPANY_ADMIN = {
  email: 'df18.admin@example.test',
  name: 'DF18 Company Admin',
} as const;

/**
 * The seeded companies. The owner has not supplied the real legal and display names yet, so they are
 * clearly placeholders (ORG-02, open question).
 */
export const SEED_COMPANIES: readonly {
  code: string;
  legalName: string;
  displayName: string;
  timezone: Timezone;
  parent?: string;
}[] = [
  {
    code: 'DF',
    legalName: 'PT DF (placeholder name)',
    displayName: 'DF (placeholder)',
    timezone: 'Asia/Jakarta',
  },
  {
    code: 'DF18',
    legalName: 'PT DF18 (placeholder name)',
    displayName: 'DF18 (placeholder)',
    timezone: 'Asia/Jakarta',
  },
  {
    code: 'DFT',
    legalName: 'PT DFT (placeholder name)',
    displayName: 'DFT (placeholder)',
    timezone: 'Asia/Makassar',
    parent: 'DF',
  },
];

/**
 * `pnpm cli db:seed` (ORG-01, ORG-02, PPL-01, ATT): development and staging demo data. Idempotent:
 * existing rows are left as they are. Refuses to run when `NODE_ENV=production`.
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
  const bootstrap = await runBootstrap(app, SEED_SUPER_ADMIN, seedIo);
  io.out(
    bootstrap.userCreated
      ? `Seeded the group and ${SEED_SUPER_ADMIN.email} (Group Super Admin).`
      : `${SEED_SUPER_ADMIN.email} already exists.`,
  );

  await runWithContext(cliContext('db:seed'), async () => {
    // Each company is created in its own tenant transaction (its audit entries carry its ID).
    const companies = app.get(CompaniesService);
    const byCode = new Map<string, CompanyRow>();
    for (const row of await companies.all({ activeOnly: false })) {
      byCode.set(row.code, row);
    }
    for (const seed of SEED_COMPANIES) {
      if (byCode.has(seed.code)) {
        continue;
      }
      const created = await companies.create({
        code: seed.code,
        legalName: seed.legalName,
        displayName: seed.displayName,
        defaultTimezone: seed.timezone,
        parentCompanyId: seed.parent === undefined ? null : (byCode.get(seed.parent)?.id ?? null),
      });
      byCode.set(seed.code, created);
      io.out(`Seeded company ${seed.code}.`);
    }

    // Users are group-scoped: one transaction without a context.
    const adminId = await app.get(DbContext).transaction(async () => {
      const users = app.get(UsersService);
      let admin = await users.findByEmail(SEED_COMPANY_ADMIN.email);
      if (admin === undefined) {
        const locale = (await app.get(GroupSettingsService).get()).defaultLocale;
        admin = await users.create({
          email: SEED_COMPANY_ADMIN.email,
          fullName: SEED_COMPANY_ADMIN.name,
          locale,
          passwordHash: await app.get(PasswordHasher).hash(SEED_PASSWORD),
        });
        io.out(`Seeded ${SEED_COMPANY_ADMIN.email} (Company Admin of DF18, HR Admin of DF).`);
      }
      return admin.id;
    });

    // Company roles live in a tenant table: each assignment runs in its company's tenant context.
    const roles = app.get(CompanyRoleAssignmentsService);
    const df18 = byCode.get('DF18');
    const df = byCode.get('DF');
    if (df18 !== undefined) {
      await roles.ensureAssigned(df18.id, adminId, 'company_admin');
    }
    if (df !== undefined) {
      await roles.ensureAssigned(df.id, adminId, 'hr_admin');
    }

    // OPS-05: the seeded admins use 2FA with the published development secret, like production.
    const mfa = app.get(MfaService);
    for (const seed of [SEED_SUPER_ADMIN, SEED_COMPANY_ADMIN]) {
      const user = await app.get(UsersService).findByEmail(seed.email);
      if (user !== undefined && (await mfa.enableDevelopmentSecret(user.id))) {
        io.out(`Turned on two-step verification for ${seed.email} (development secret).`);
      }
    }

    // PPL-01: company structure and about twelve employees, one of them in both DF and DF18.
    await seedPeople(app, byCode, SEED_PASSWORD, io);

    // ATT: sample holidays.
    await seedAttendance(app, byCode, io);

    // APR-01: DF's two-step leave flow.
    await seedApprovals(app, byCode, io);

    // ATT-12: a pending attendance correction of DF.
    await seedCorrections(app, byCode, io);

    // LEV-03: DF's opening balances and the grants due.
    await seedLeave(app, byCode, io);

    // PLT-04: a few notifications for the bell.
    await seedNotifications(app, byCode, io);
  });
  io.out(
    `Seeded users sign in with the password "${SEED_PASSWORD}", except wahyu.saputra and ` +
      'lina.marlina of DFT, who have no password yet (invite them).',
  );
  io.out(
    `${SEED_SUPER_ADMIN.email} and ${SEED_COMPANY_ADMIN.email} also need a 6-digit code: run ` +
      '`pnpm cli mfa:code --email <email>`, or add the development secret ' +
      `${DEVELOPMENT_TOTP_SECRET} to an authenticator app.`,
  );
}

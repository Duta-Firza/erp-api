import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { CliModule } from '../../src/cli/cli.module';
import { CliError, type CliIo } from '../../src/cli/cli-io';
import { runBootstrap } from '../../src/cli/commands/bootstrap.command';
import { runMfaCode } from '../../src/cli/commands/mfa-code.command';
import { runMfaReset } from '../../src/cli/commands/mfa-reset.command';
import { runMfaRotateKey } from '../../src/cli/commands/mfa-rotate-key.command';
import { runPrivacyExport } from '../../src/cli/commands/privacy-export.command';
import {
  runSeed,
  SEED_COMPANY_ADMIN,
  SEED_PASSWORD,
  SEED_SUPER_ADMIN,
} from '../../src/cli/commands/seed.command';
import {
  SEED_CLOCK_EVENTS,
  SEED_FLEXIBLE_SCHEDULE,
  SEED_GROUP_HOLIDAYS,
  SEED_INCOMPLETE_DAY,
} from '../../src/cli/commands/seed-attendance';
import { runSetPassword } from '../../src/cli/commands/set-password.command';
import { type AppEnv, DEVELOPMENT_MFA_ENCRYPTION_KEY } from '../../src/config/env';
import {
  attendanceConsents,
  attendanceCorrections,
  attendanceDays,
  attendanceEvents,
  attendancePolicies,
  auditLogs,
  companies,
  companyRoleAssignments,
  departments,
  employeeSchedules,
  employees,
  groupRoleAssignments,
  groupSettings,
  holidays,
  roles,
  sessions,
  userMfa,
  userRecoveryCodes,
  users,
  workSchedules,
} from '../../src/db/schema';
import { base32Decode } from '../../src/iam/mfa/base32';
import { DEVELOPMENT_TOTP_SECRET } from '../../src/iam/mfa/mfa.service';
import { keyIdOf, SecretBox } from '../../src/iam/mfa/secret-box';
import { totp } from '../../src/iam/mfa/totp';
import { PasswordHasher } from '../../src/iam/passwords/password-hasher';
import { GroupRoleAssignmentsService } from '../../src/iam/roles/group-role-assignments.service';
import { generateSessionToken, hashSessionToken } from '../../src/iam/sessions/session-token';
import { asSystem, createTestDb, insertUser, type TestDb, uniqueEmail } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { enableMfa } from '../support/mfa';
import { TEST_ENV } from '../support/test-env';

const PASSWORD = 'Kopi-tubruk-di-Makassar';

let database: IsolatedDatabase;
let testDb: TestDb;
let env: AppEnv;
let app: INestApplicationContext;

function io(password: string = PASSWORD): CliIo & { lines: string[]; asked: number } {
  const state = {
    lines: [] as string[],
    asked: 0,
    out: (line: string) => {
      state.lines.push(line);
    },
    readNewPassword: async () => {
      state.asked++;
      return password;
    },
  };
  return state;
}

/** Audit entries written by the CLI, oldest first. */
function cliEntries() {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.actorType, 'cli'))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

async function userByEmail(email: string) {
  const [row] = await testDb.db.select().from(users).where(eq(users.email, email));
  return row;
}

async function isSuperAdmin(userId: string): Promise<boolean> {
  const rows = await testDb.db
    .select({ id: groupRoleAssignments.id })
    .from(groupRoleAssignments)
    .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
    .where(and(eq(groupRoleAssignments.userId, userId), eq(roles.code, 'group_super_admin')));
  return rows.length === 1;
}

beforeAll(async () => {
  // Own database: the first bootstrap needs an empty group.
  database = await createIsolatedDatabase();
  testDb = createTestDb(database.appUrl);
  env = { ...TEST_ENV, DATABASE_URL: database.appUrl };
  app = await NestFactory.createApplicationContext(CliModule.forRoot(env), { logger: false });
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

describe('pnpm cli bootstrap (ORG-01)', () => {
  it('leaves nothing behind when a step fails', async () => {
    const failing = await Test.createTestingModule({ imports: [CliModule.forRoot(env)] })
      .overrideProvider(GroupRoleAssignmentsService)
      .useValue({
        anyHolder: async () => false,
        ensureAssigned: async () => {
          throw new Error('role step failed');
        },
      })
      .compile();
    const email = uniqueEmail('rollback');
    try {
      await expect(
        runBootstrap(failing, { email, name: 'Rolled Back', groupName: 'Should Not Stick' }, io()),
      ).rejects.toThrow('role step failed');
    } finally {
      await failing.close();
    }
    expect(await userByEmail(email)).toBeUndefined();
    expect(await cliEntries()).toEqual([]);
    const [settings] = await testDb.db.select().from(groupSettings);
    expect(settings?.name).toBe('Duta Firza Group');
  });

  it('creates the group, the user and the role on an empty database, with three cli entries', async () => {
    const email = uniqueEmail('founder');
    const result = await runBootstrap(app, { email, name: 'Founding Admin' }, io());
    expect(result).toEqual({
      firstBootstrap: true,
      userCreated: true,
      passwordReset: false,
      roleAssigned: true,
      groupName: 'Duta Firza Group',
    });

    const user = await userByEmail(email);
    expect(user).toMatchObject({ fullName: 'Founding Admin', locale: 'id', status: 'active' });
    expect(user?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await new PasswordHasher().verify(user?.passwordHash ?? '', PASSWORD)).toBe(true);
    expect(await isSuperAdmin(user?.id ?? '')).toBe(true);

    const entries = await cliEntries();
    expect(entries.map((entry) => `${entry.entityType} · ${entry.action}`)).toEqual([
      'group_settings · create',
      'user · create',
      'role_assignment · create',
    ]);
    expect(entries.every((entry) => entry.actorUserId === null && entry.companyId === null)).toBe(
      true,
    );
    expect(JSON.stringify(entries)).not.toContain(PASSWORD);
    expect(JSON.stringify(entries)).not.toContain('argon2id');
  });

  it('only adds the new user and role when run again with another email', async () => {
    const before = (await cliEntries()).length;
    const email = uniqueEmail('second');
    const result = await runBootstrap(app, { email, name: 'Second Admin' }, io());
    expect(result).toMatchObject({ firstBootstrap: false, userCreated: true, roleAssigned: true });
    const added = (await cliEntries()).slice(before);
    expect(added.map((entry) => `${entry.entityType} · ${entry.action}`)).toEqual([
      'user · create',
      'role_assignment · create',
    ]);
    const [settings] = await testDb.db.select().from(groupSettings);
    expect(settings?.name).toBe('Duta Firza Group');
  });

  it('renames the group only with --group-name, audited as an update', async () => {
    const email = uniqueEmail('renamer');
    await runBootstrap(app, { email, name: 'Renamer', groupName: 'Duta Firza Holding' }, io());
    const [settings] = await testDb.db.select().from(groupSettings);
    expect(settings).toMatchObject({ name: 'Duta Firza Holding', updatedBy: null });
    const update = (await cliEntries()).find(
      (entry) => entry.entityType === 'group_settings' && entry.action === 'update',
    );
    expect(update?.changes).toEqual({
      name: { from: 'Duta Firza Group', to: 'Duta Firza Holding' },
    });
    await runBootstrap(app, { email, groupName: 'Duta Firza Group' }, io());
  });

  it('gives an existing user the role without touching the password', async () => {
    const email = uniqueEmail('existing');
    const hasher = new PasswordHasher();
    const originalHash = await hasher.hash('Original-password-1');
    await testDb.db
      .insert(users)
      .values({ email, fullName: 'Existing User', passwordHash: originalHash });
    const input = io();
    const result = await runBootstrap(app, { email }, input);
    expect(result).toMatchObject({ userCreated: false, passwordReset: false, roleAssigned: true });
    expect(input.asked).toBe(0);
    const user = await userByEmail(email);
    expect(user?.passwordHash).toBe(originalHash);
    expect(await isSuperAdmin(user?.id ?? '')).toBe(true);

    const again = await runBootstrap(app, { email }, io());
    expect(again).toMatchObject({ roleAssigned: false });
  });

  it('changes the password with --reset-password and revokes the sessions', async () => {
    const email = uniqueEmail('reset');
    await runBootstrap(app, { email, name: 'Reset Me' }, io('First-password-123'));
    const user = await userByEmail(email);
    const now = Date.now();
    await testDb.db.insert(sessions).values({
      userId: user?.id ?? '',
      tokenHash: hashSessionToken(generateSessionToken()),
      expiresAt: new Date(now + 60_000),
      absoluteExpiresAt: new Date(now + 120_000),
    });

    const result = await runBootstrap(
      app,
      { email, resetPassword: true },
      io('Second-password-123'),
    );
    expect(result).toMatchObject({ passwordReset: true, roleAssigned: false });
    const updated = await userByEmail(email);
    expect(
      await new PasswordHasher().verify(updated?.passwordHash ?? '', 'Second-password-123'),
    ).toBe(true);
    const active = await testDb.db
      .select()
      .from(sessions)
      .where(
        and(eq(sessions.userId, user?.id ?? ''), ne(sessions.revokedReason, 'password_reset')),
      );
    expect(active).toEqual([]);
    const entry = (await cliEntries()).at(-1);
    expect(entry).toMatchObject({
      entityType: 'user',
      action: 'password_reset',
      metadata: { revokedSessions: 1 },
    });
  });

  it('refuses invalid input before touching the database', async () => {
    await expect(runBootstrap(app, { email: 'not-an-email', name: 'X Y' }, io())).rejects.toThrow(
      CliError,
    );
    await expect(runBootstrap(app, { email: uniqueEmail('noname') }, io())).rejects.toThrow(
      /--name/,
    );
  });
});

describe('pnpm cli user:set-password', () => {
  it('sets the password, revokes sessions and audits a password reset', async () => {
    const email = uniqueEmail('forgot');
    await runBootstrap(app, { email, name: 'Forgetful' }, io('First-password-123'));
    const input = io('Brand-new-password-1');
    expect(await runSetPassword(app, { email: email.toUpperCase() }, input)).toEqual({
      revokedSessions: 0,
    });
    const user = await userByEmail(email);
    expect(
      await new PasswordHasher().verify(user?.passwordHash ?? '', 'Brand-new-password-1'),
    ).toBe(true);
    expect((await cliEntries()).at(-1)).toMatchObject({
      action: 'password_reset',
      entityId: user?.id,
    });
    expect(input.lines.join('\n')).not.toContain('Brand-new-password-1');
  });

  it('fails for an unknown email', async () => {
    await expect(runSetPassword(app, { email: uniqueEmail('ghost') }, io())).rejects.toThrow(
      /No user has that email/,
    );
  });
});

describe('pnpm cli db:seed', () => {
  it('refuses to run in production', async () => {
    await expect(
      runSeed(app, { NODE_ENV: 'production' }, { out: () => undefined }),
    ).rejects.toThrow(/refuses to run when NODE_ENV=production/);
    expect(await userByEmail(SEED_SUPER_ADMIN.email)).toBeUndefined();
  });

  it('seeds the super admin, the companies and the DF18 admin, idempotently', async () => {
    await runSeed(app, { NODE_ENV: 'development' }, { out: () => undefined });
    const admin = await userByEmail(SEED_SUPER_ADMIN.email);
    expect(await new PasswordHasher().verify(admin?.passwordHash ?? '', SEED_PASSWORD)).toBe(true);
    expect(await isSuperAdmin(admin?.id ?? '')).toBe(true);

    const seeded = await testDb.db.select().from(companies).orderBy(companies.code);
    const df = seeded.find((row) => row.code === 'DF');
    expect(seeded.map((row) => [row.code, row.defaultTimezone, row.status])).toEqual([
      ['DF', 'Asia/Jakarta', 'active'],
      ['DF18', 'Asia/Jakarta', 'active'],
      ['DFT', 'Asia/Makassar', 'active'],
    ]);
    expect(seeded.find((row) => row.code === 'DFT')?.parentCompanyId).toBe(df?.id);
    expect(seeded.every((row) => row.legalName.includes('placeholder'))).toBe(true);

    const companyAdmin = await userByEmail(SEED_COMPANY_ADMIN.email);
    const rolesIn = async (companyId: string) =>
      asSystem(() =>
        testDb.dbContext.withTenant(companyId, (tx) =>
          tx
            .select({ code: roles.code })
            .from(companyRoleAssignments)
            .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
            .where(eq(companyRoleAssignments.userId, companyAdmin?.id ?? '')),
        ),
      );
    const df18 = seeded.find((row) => row.code === 'DF18');
    expect(await rolesIn(df18?.id ?? '')).toEqual([{ code: 'company_admin' }]);
    expect(await rolesIn(df?.id ?? '')).toEqual([{ code: 'hr_admin' }]);

    // PPL-01: about twelve employees, with managers, and one person in both DF and DF18.
    const employeesIn = async (companyId: string) =>
      asSystem(() =>
        testDb.dbContext.withTenant(companyId, (tx) =>
          tx
            .select({
              userId: employees.userId,
              status: employees.status,
              managerEmployeeId: employees.managerEmployeeId,
              departmentId: employees.departmentId,
              workLocationId: employees.workLocationId,
            })
            .from(employees)
            .where(eq(employees.companyId, companyId)),
        ),
      );
    const dft = seeded.find((row) => row.code === 'DFT');
    const inDf = await employeesIn(df?.id ?? '');
    const inDf18 = await employeesIn(df18?.id ?? '');
    const inDft = await employeesIn(dft?.id ?? '');
    expect([inDf.length, inDf18.length, inDft.length]).toEqual([5, 4, 5]);
    const all = [...inDf, ...inDf18, ...inDft];
    expect(all.every((row) => row.status === 'active' && row.workLocationId !== null)).toBe(true);
    expect(all.filter((row) => row.managerEmployeeId !== null).length).toBeGreaterThanOrEqual(7);
    const rina = await userByEmail('rina.wijaya@example.test');
    expect(inDf.some((row) => row.userId === rina?.id)).toBe(true);
    expect(inDf18.some((row) => row.userId === rina?.id)).toBe(true);
    expect(rina?.activeEmploymentCount).toBe(2);
    expect(await new PasswordHasher().verify(rina?.passwordHash ?? '', SEED_PASSWORD)).toBe(true);
    // PPL-03: Siti shows her phone in the directory; she still signs in with the seed password.
    const siti = await userByEmail('siti.rahayu@example.test');
    expect(siti).toMatchObject({ phone: '+6281211110002', showPhoneInDirectory: true });
    expect(await new PasswordHasher().verify(siti?.passwordHash ?? '', SEED_PASSWORD)).toBe(true);
    // IAM-03: two DFT employees without a password, to try invitations.
    for (const email of ['wahyu.saputra@example.test', 'lina.marlina@example.test']) {
      const user = await userByEmail(email);
      expect(user?.passwordHash).toBeNull();
      expect(inDft.some((row) => row.userId === user?.id)).toBe(true);
    }
    const heads = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx.select({ code: departments.code, head: departments.headEmployeeId }).from(departments),
      ),
    );
    expect(heads.find((row) => row.code === 'OPS')?.head).not.toBeNull();

    // ATT-01: sample group holidays of the current year, clearly named, and one DF holiday.
    const groupHolidays = await testDb.db.select().from(holidays).where(isNull(holidays.companyId));
    expect(groupHolidays.length).toBe(SEED_GROUP_HOLIDAYS.length);
    expect(groupHolidays.every((row) => row.name.endsWith('(contoh)'))).toBe(true);
    const dfHolidays = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx
          .select({ name: holidays.name, type: holidays.type })
          .from(holidays)
          .where(eq(holidays.companyId, df?.id ?? '')),
      ),
    );
    expect(dfHolidays).toEqual([{ name: 'Ulang Tahun DF (contoh)', type: 'company' }]);

    // ATT-02: every company has its default schedule; DF also has a flexible one for two people.
    const schedulesOf = async (companyId: string) =>
      asSystem(() =>
        testDb.dbContext.withTenant(companyId, (tx) =>
          tx
            .select({
              id: workSchedules.id,
              code: workSchedules.code,
              isDefault: workSchedules.isDefault,
            })
            .from(workSchedules)
            .orderBy(workSchedules.code),
        ),
      );
    expect(await schedulesOf(df?.id ?? '')).toEqual([
      { id: expect.any(String), code: 'FLEKSIBEL', isDefault: false },
      { id: expect.any(String), code: 'REGULER', isDefault: true },
    ]);
    expect(await schedulesOf(dft?.id ?? '')).toEqual([
      { id: expect.any(String), code: 'REGULER', isDefault: true },
    ]);
    const flexibleAssignments = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) => tx.select().from(employeeSchedules)),
    );
    expect(flexibleAssignments).toHaveLength(SEED_FLEXIBLE_SCHEDULE.employees.length);

    // ATT-03: every company has its attendance policy row, created with the company.
    for (const company of seeded) {
      const policy = await asSystem(() =>
        testDb.dbContext.withTenant(company.id, (tx) =>
          tx.select({ mode: attendancePolicies.locationMode }).from(attendancePolicies),
        ),
      );
      expect(policy, company.code).toEqual([{ mode: 'flag' }]);
    }

    // ATT-04: consents and five past days of clock events for some DF employees, none for Siti;
    // ATT-11: one clock-in without a clock-out for Rina.
    const clockRows = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx
          .select({
            employeeId: attendanceEvents.employeeId,
            kind: attendanceEvents.kind,
            localDate: attendanceEvents.localDate,
          })
          .from(attendanceEvents),
      ),
    );
    expect(clockRows).toHaveLength(SEED_CLOCK_EVENTS.employees.length * 10 + 1);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    expect(clockRows.every((row) => row.localDate < today)).toBe(true);
    const sitiUser = await userByEmail('siti.rahayu@example.test');
    const [sitiEmployee] = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx
          .select({ id: employees.id })
          .from(employees)
          .where(eq(employees.userId, sitiUser?.id ?? '')),
      ),
    );
    expect(sitiEmployee).toBeDefined();
    expect(clockRows.some((row) => row.employeeId === sitiEmployee?.id)).toBe(false);
    const consents = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx.select({ employeeId: attendanceConsents.employeeId }).from(attendanceConsents),
      ),
    );
    expect(consents).toHaveLength(SEED_CLOCK_EVENTS.employees.length + 1);
    expect(consents.some((row) => row.employeeId === sitiEmployee?.id)).toBe(false);

    // ATT-07: DF starts on its earliest seeded event; seeded days are present, Siti's absent.
    const earliest = [...clockRows].sort((x, y) => x.localDate.localeCompare(y.localDate))[0];
    const [dfPolicy] = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx.select({ start: attendancePolicies.attendanceStartDate }).from(attendancePolicies),
      ),
    );
    expect(dfPolicy?.start).toBe(earliest?.localDate);
    const dayRows = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx
          .select({
            employeeId: attendanceDays.employeeId,
            localDate: attendanceDays.localDate,
            status: attendanceDays.status,
          })
          .from(attendanceDays),
      ),
    );
    const rinaUser = await userByEmail(SEED_INCOMPLETE_DAY.email);
    const rinaEvents = clockRows.filter((row) =>
      clockRows.every((other) => other.employeeId !== row.employeeId || other === row),
    );
    expect(rinaEvents).toHaveLength(1);
    expect(rinaEvents[0]?.kind).toBe('in');
    const seededDays = dayRows.filter((row) =>
      clockRows.some(
        (event) => event.employeeId === row.employeeId && event.localDate === row.localDate,
      ),
    );
    expect(seededDays).toHaveLength(SEED_CLOCK_EVENTS.employees.length * 5 + 1);
    expect(seededDays.filter((row) => row.status === 'present')).toHaveLength(
      SEED_CLOCK_EVENTS.employees.length * 5,
    );
    expect(
      seededDays.filter((row) => row.status === 'incomplete').map((row) => row.localDate),
    ).toEqual([rinaEvents[0]?.localDate]);
    expect(rinaUser).toBeDefined();
    const sitiDays = dayRows.filter(
      (row) => row.employeeId === sitiEmployee?.id && row.localDate < today,
    );
    expect(sitiDays.length).toBeGreaterThanOrEqual(5);
    expect(sitiDays.some((row) => row.status === 'absent')).toBe(true);

    // ATT-12: Rina asks to add the missing clock-out of her incomplete day, pending approval.
    const corrections = await asSystem(() =>
      testDb.dbContext.withTenant(df?.id ?? '', (tx) =>
        tx
          .select({
            localDate: attendanceCorrections.localDate,
            status: attendanceCorrections.status,
            changes: attendanceCorrections.changes,
            approvalInstanceId: attendanceCorrections.approvalInstanceId,
          })
          .from(attendanceCorrections),
      ),
    );
    expect(corrections).toEqual([
      {
        localDate: rinaEvents[0]?.localDate,
        status: 'pending',
        changes: [{ action: 'add', kind: 'out', time: '16:30', nextDay: false }],
        approvalInstanceId: expect.any(String),
      },
    ]);

    // OPS-05: the two seeded admins have 2FA with the development secret; employees have none.
    const mfaRows = await testDb.db
      .select({ userId: userMfa.userId, status: userMfa.status })
      .from(userMfa);
    expect(mfaRows.map((row) => row.userId).sort()).toEqual([admin?.id, companyAdmin?.id].sort());
    expect(mfaRows.every((row) => row.status === 'active')).toBe(true);
    const now = new Date();
    const lines: string[] = [];
    const code = await runMfaCode(
      app,
      { NODE_ENV: 'development' },
      { email: SEED_SUPER_ADMIN.email },
      { out: (line) => lines.push(line) },
      now,
    );
    expect(code).toBe(totp(base32Decode(DEVELOPMENT_TOTP_SECRET), now));
    expect(lines[0]).toContain(code);
    await expect(
      runMfaCode(app, { NODE_ENV: 'production' }, { email: SEED_SUPER_ADMIN.email }, io()),
    ).rejects.toThrow(/refuses to run when NODE_ENV=production/);
    await expect(
      runMfaCode(app, { NODE_ENV: 'development' }, { email: 'rina.wijaya@example.test' }, io()),
    ).rejects.toThrow(/has no two-factor authentication/);

    const before = (await cliEntries()).length;
    await runSeed(app, { NODE_ENV: 'development' }, { out: () => undefined });
    expect((await cliEntries()).length).toBe(before);
    expect((await employeesIn(df?.id ?? '')).length).toBe(5);
  });
});

describe('pnpm cli mfa:reset and mfa:rotate-key (OPS-05)', () => {
  it('resets a user’s 2FA, revokes their sessions and audits it as the CLI', async () => {
    const user = await insertUser(testDb.db);
    await enableMfa(testDb.db, user.id);
    const tokenHash = hashSessionToken(generateSessionToken());
    await testDb.db.insert(sessions).values({
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 86_400_000),
      absoluteExpiresAt: new Date(Date.now() + 86_400_000),
    });
    await expect(runMfaReset(app, { email: user.email, reason: 'hp' }, io())).rejects.toThrow(
      /5 to 500 characters/,
    );
    const output = io();
    const result = await runMfaReset(
      app,
      { email: user.email, reason: 'Lost phone, ticket 42' },
      output,
    );
    expect(result).toEqual({ revokedSessions: 1 });
    expect(output.lines[0]).toContain('1 session(s) revoked');
    expect(await testDb.db.select().from(userMfa).where(eq(userMfa.userId, user.id))).toEqual([]);
    expect(
      await testDb.db.select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id)),
    ).toEqual([]);
    const [session] = await testDb.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, tokenHash));
    expect(session?.revokedReason).toBe('mfa_reset');
    const entry = (await cliEntries()).find(
      (row) => row.entityId === user.id && row.action === 'mfa_reset',
    );
    expect(entry).toMatchObject({
      actorType: 'cli',
      metadata: { reason: 'Lost phone, ticket 42', revokedSessions: 1 },
    });
    await expect(
      runMfaReset(app, { email: user.email, reason: 'Again please' }, io()),
    ).rejects.toThrow(/has no active two-step verification/);
  });

  it('re-encrypts every secret with the new key and keeps the codes working', async () => {
    const user = await insertUser(testDb.db);
    const mfa = await enableMfa(testDb.db, user.id);
    const newKey = Buffer.alloc(32, 9).toString('base64');
    const rotating = await NestFactory.createApplicationContext(
      CliModule.forRoot({
        ...env,
        MFA_ENCRYPTION_KEY: newKey,
        MFA_ENCRYPTION_KEY_PREVIOUS: DEVELOPMENT_MFA_ENCRYPTION_KEY,
      }),
      { logger: false },
    );
    try {
      const output = io();
      const { rotated } = await runMfaRotateKey(rotating, output);
      expect(rotated).toBeGreaterThanOrEqual(1);
      expect(output.lines[0]).toContain(keyIdOf(Buffer.from(newKey, 'base64')));
      const [row] = await testDb.db.select().from(userMfa).where(eq(userMfa.userId, user.id));
      expect(row?.keyId).toBe(keyIdOf(Buffer.from(newKey, 'base64')));
      const opened = SecretBox.fromBase64(newKey).open(
        row?.secretEncrypted ?? Buffer.alloc(0),
        row?.keyId ?? '',
        user.id,
      );
      expect(opened.equals(mfa.secret)).toBe(true);
      // A second run has nothing left to do.
      expect((await runMfaRotateKey(rotating, io())).rotated).toBe(0);
    } finally {
      await rotating.close();
    }
    // Without the new key the rows cannot be opened: the command says so and fails.
    await expect(runMfaRotateKey(app, io())).rejects.toThrow(/could not be opened/);
  });
});

describe('pnpm cli privacy:export (OPS-05)', () => {
  it('writes one person’s data across companies to a private file and audits it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'privacy-export-'));
    const out = join(dir, 'rina.json');
    try {
      const rina = await userByEmail('rina.wijaya@example.test');
      const output = io();
      const result = await runPrivacyExport(
        app,
        { email: 'rina.wijaya@example.test', out },
        output,
      );
      expect(result).toEqual({ companies: 2 });
      expect(output.lines[0]).toContain('2 company(ies)');
      expect((await stat(out)).mode & 0o777).toBe(0o600);
      const text = await readFile(out, 'utf8');
      const file = JSON.parse(text) as {
        format: string;
        user: Record<string, unknown>;
        twoFactor: { enabled: boolean };
        sessions: unknown[];
        notifications: unknown[];
        companies: {
          company: { code: string };
          employments: { userId: string; positions: unknown[] }[];
          attendance: { consents: unknown[]; events: unknown[]; days: unknown[] };
          leave: { requests: unknown[]; ledger: unknown[] };
          approvalActions: unknown[];
        }[];
        auditEntries: { actorUserId: string | null; entityId: string | null }[];
      };
      expect(file.format).toBe('bilo-privacy-export/1');
      expect(file.user).toMatchObject({ id: rina?.id, email: 'rina.wijaya@example.test' });
      expect(file.user).not.toHaveProperty('passwordHash');
      expect(text).not.toContain('$argon2id$');
      expect(file.twoFactor).toEqual({
        enabled: false,
        enabledAt: null,
        recoveryCodesRemaining: null,
      });
      expect(file.companies.map((item) => item.company.code)).toEqual(['DF', 'DF18']);
      for (const item of file.companies) {
        expect(item.employments.length).toBeGreaterThan(0);
        expect(item.employments.every((row) => row.userId === rina?.id)).toBe(true);
        expect(Array.isArray(item.attendance.events)).toBe(true);
        expect(Array.isArray(item.leave.ledger)).toBe(true);
        expect(Array.isArray(item.approvalActions)).toBe(true);
      }
      const df = file.companies.find((item) => item.company.code === 'DF');
      expect(df?.attendance.events.length).toBeGreaterThan(0);
      expect(text).not.toContain('requestHash');
      expect(
        file.auditEntries.every(
          (entry) => entry.actorUserId === rina?.id || entry.entityId !== null,
        ),
      ).toBe(true);
      expect(Array.isArray(file.sessions)).toBe(true);
      expect(Array.isArray(file.notifications)).toBe(true);

      const entry = (await cliEntries()).find(
        (row) => row.entityId === rina?.id && row.action === 'privacy_export',
      );
      expect(entry).toMatchObject({ actorType: 'cli', metadata: { companies: 2 } });
      expect(JSON.stringify(entry)).not.toContain(out);

      await expect(
        runPrivacyExport(app, { email: 'rina.wijaya@example.test', out }, io()),
      ).rejects.toThrow(/already exists/);
      await expect(
        runPrivacyExport(app, { email: 'nobody@example.test', out: join(dir, 'x.json') }, io()),
      ).rejects.toThrow(/No user/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the real command line', () => {
  function cli(
    args: string[],
    stdin?: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        ['--require', '@swc-node/register', resolve(__dirname, '../../src/cli/main.ts'), ...args],
        {
          cwd: resolve(__dirname, '../..'),
          env: {
            PATH: process.env.PATH ?? '',
            NODE_ENV: 'test',
            LOG_LEVEL: 'silent',
            DATABASE_URL: database.appUrl,
            REDIS_URL: inject('redisUrl'),
            APP_ORIGIN: 'http://localhost:5173',
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
      child.stdin.end(stdin ?? '');
    });
  }

  it('bootstraps with --password-stdin and never prints the password', async () => {
    const email = uniqueEmail('stdin');
    const result = await cli(
      ['bootstrap', '--email', email, '--name', 'Stdin Admin', '--password-stdin'],
      `${PASSWORD}\n`,
    );
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Created user ${email}.`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(PASSWORD);
    const user = await userByEmail(email);
    expect(await new PasswordHasher().verify(user?.passwordHash ?? '', PASSWORD)).toBe(true);
  }, 30_000);

  it('refuses a password given as an argument', async () => {
    const result = await cli([
      'bootstrap',
      '--email',
      uniqueEmail('argv'),
      '--password',
      'Secret-password-9',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/Unknown option '--password'/);
    expect(result.stderr).not.toContain('Secret-password-9');
  }, 30_000);

  it('refuses a weak password from standard input', async () => {
    const result = await cli(
      ['bootstrap', '--email', uniqueEmail('weak'), '--name', 'Weak Pass', '--password-stdin'],
      'password123\n',
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/too common/);
  }, 30_000);
});

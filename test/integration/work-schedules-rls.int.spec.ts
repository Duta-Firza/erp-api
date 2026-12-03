import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { MIGRATIONS_FOLDER } from '../../src/db/migrator';
import { companySettings, employeeSchedules, employees, workSchedules } from '../../src/db/schema';
import {
  asSystem,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
  uniqueSuffix,
} from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { sqlStateOf, withClient } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

const EXCLUSION_VIOLATION = '23P01';
const INSUFFICIENT_PRIVILEGE = '42501';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

const WEEK = Object.fromEntries(
  ['1', '2', '3', '4', '5', '6', '7'].map((key) => [
    key,
    { working: Number(key) <= 5, start: '08:00', end: '17:00' },
  ]),
);

async function insertSchedule(companyId: string, tx: Transaction): Promise<string> {
  const [row] = await tx
    .insert(workSchedules)
    .values({
      companyId,
      code: `S-${uniqueSuffix(6)}`.toUpperCase(),
      name: 'Shift',
      type: 'fixed',
      days: WEEK,
    })
    .returning({ id: workSchedules.id });
  return row?.id ?? '';
}

async function insertEmployee(companyId: string, tx: Transaction): Promise<string> {
  const user = await insertUser(tx);
  const [row] = await tx
    .insert(employees)
    .values({
      companyId,
      userId: user.id,
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
    })
    .returning({ id: employees.id });
  return row?.id ?? '';
}

describe('work_schedules and employee_schedules (tenant tables, ATT-02)', () => {
  it('isolates schedules between companies, and never deletes them', async () => {
    await expectTenantIsolation(testDb, workSchedules, insertSchedule);
  });

  it('isolates assignments between companies', async () => {
    await expectTenantIsolation(testDb, employeeSchedules, async (companyId, tx) => {
      const [row] = await tx
        .insert(employeeSchedules)
        .values({
          companyId,
          employeeId: await insertEmployee(companyId, tx),
          scheduleId: await insertSchedule(companyId, tx),
          effectiveFrom: '2026-02-01',
        })
        .returning({ id: employeeSchedules.id });
      return row?.id ?? '';
    });
  });

  it('rejects overlapping assignments of one employee with the exclusion constraint', async () => {
    const company = await insertCompany(testDb.db);
    await asSystem(() =>
      testDb.dbContext.withTenant(company.id, async (tx) => {
        const employeeId = await insertEmployee(company.id, tx);
        const other = await insertEmployee(company.id, tx);
        const scheduleId = await insertSchedule(company.id, tx);
        const assign = (id: string, effectiveFrom: string, effectiveTo: string | null) =>
          tx
            .insert(employeeSchedules)
            .values({
              companyId: company.id,
              employeeId: id,
              scheduleId,
              effectiveFrom,
              effectiveTo,
            })
            .returning({ id: employeeSchedules.id });
        await assign(employeeId, '2026-01-01', '2026-01-31');
        await assign(employeeId, '2026-02-01', null);
        await assign(other, '2026-01-15', null);
        await tx.execute(sql.raw('savepoint overlap'));
        expect(await sqlStateOf(assign(employeeId, '2026-01-31', '2026-02-01'))).toBe(
          EXCLUSION_VIOLATION,
        );
        await tx.execute(sql.raw('rollback to savepoint overlap'));
        expect(await sqlStateOf(assign(employeeId, '2030-01-01', null))).toBe(EXCLUSION_VIOLATION);
        await tx.execute(sql.raw('rollback to savepoint overlap'));
        const removed = tx.delete(workSchedules).where(eq(workSchedules.id, scheduleId));
        expect(await sqlStateOf(removed)).toBe(INSUFFICIENT_PRIVILEGE);
        await tx.execute(sql.raw('rollback to savepoint overlap'));
      }),
    );
  });

  it('allows one default per company', async () => {
    const company = await insertCompany(testDb.db);
    const insertDefault = (tx: Transaction) =>
      tx.insert(workSchedules).values({
        companyId: company.id,
        code: `D-${uniqueSuffix(4)}`.toUpperCase(),
        name: 'Default',
        type: 'fixed',
        days: WEEK,
        isDefault: true,
      });
    await asSystem(() => testDb.dbContext.withTenant(company.id, insertDefault));
    expect(
      await sqlStateOf(asSystem(() => testDb.dbContext.withTenant(company.id, insertDefault))),
    ).toBe('23505');
  });
});

describe('the default schedule backfill (migration 0033)', () => {
  let database: IsolatedDatabase;
  let isolated: TestDb;

  beforeAll(async () => {
    database = await createIsolatedDatabase();
    isolated = createTestDb(database.appUrl);
  });

  afterAll(async () => {
    await isolated.close();
    await database.drop();
  });

  it('gives every company without a default the "Reguler" schedule of its work week, once', async () => {
    const plain = await insertCompany(isolated.db);
    const sixDays = await insertCompany(isolated.db);
    await asSystem(() =>
      isolated.dbContext.withTenant(sixDays.id, (tx) =>
        tx.insert(companySettings).values({ companyId: sixDays.id, workWeek: [1, 2, 3, 4, 5, 6] }),
      ),
    );
    const migration = readFileSync(
      join(MIGRATIONS_FOLDER, '0033_attendance_work_schedules_rls.sql'),
      'utf8',
    );
    const backfill = migration
      .slice(migration.indexOf('-- backfill:start'), migration.indexOf('-- backfill:end'))
      .replaceAll('--> statement-breakpoint', '');
    await withClient(database.ownerUrl, (owner) => owner.query(backfill));
    await withClient(database.ownerUrl, (owner) => owner.query(backfill));

    const defaults = async (companyId: string) =>
      asSystem(() =>
        isolated.dbContext.withTenant(companyId, (tx) =>
          tx
            .select()
            .from(workSchedules)
            .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true))),
        ),
      );
    const [reguler] = await defaults(plain.id);
    expect(reguler).toMatchObject({
      code: 'REGULER',
      name: 'Reguler',
      type: 'fixed',
      breakMinutes: 60,
      lateGraceMinutes: 0,
      earlyOutGraceMinutes: 0,
    });
    expect(reguler?.days['1']).toEqual({ working: true, start: '08:00', end: '17:00' });
    expect(reguler?.days['6']).toEqual({ working: false, start: null, end: null });
    const six = await defaults(sixDays.id);
    expect(six).toHaveLength(1);
    expect(six[0]?.days['6']).toEqual({ working: true, start: '08:00', end: '17:00' });
    expect(six[0]?.days['7']?.working).toBe(false);
  });
});

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import {
  departments,
  employeePositions,
  employees,
  positions,
  users,
  workLocations,
} from '../../src/db/schema';
import {
  asSystem,
  asUser,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
  uniqueSuffix,
} from '../support/db';
import { sqlStateOf } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

const FOREIGN_KEY_VIOLATION = '23503';
const INSUFFICIENT_PRIVILEGE = '42501';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

async function insertEmployee(
  tx: Transaction,
  companyId: string,
  values: Partial<typeof employees.$inferInsert> = {},
): Promise<string> {
  const userId = values.userId ?? (await insertUser(tx)).id;
  const [row] = await tx
    .insert(employees)
    .values({
      companyId,
      userId,
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
      ...values,
    })
    .returning({ id: employees.id });
  return row?.id ?? '';
}

async function insertPosition(tx: Transaction, companyId: string): Promise<string> {
  const [row] = await tx
    .insert(positions)
    .values({ companyId, title: 'Probe', code: `P-${uniqueSuffix(6)}`.toUpperCase() })
    .returning({ id: positions.id });
  return row?.id ?? '';
}

const inTenant = <T>(companyId: string, fn: (tx: Transaction) => Promise<T>) =>
  asSystem(() => testDb.dbContext.withTenant(companyId, fn));

describe('employees and employee_positions RLS (PPL-01)', () => {
  it('isolates employees (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, employees, (companyId, tx) =>
      insertEmployee(tx, companyId),
    );
  });

  it('isolates employee positions (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, employeePositions, async (companyId, tx) => {
      const employeeId = await insertEmployee(tx, companyId);
      const positionId = await insertPosition(tx, companyId);
      const [row] = await tx
        .insert(employeePositions)
        .values({ companyId, employeeId, positionId, startDate: '2026-01-05' })
        .returning({ id: employeePositions.id });
      return row?.id ?? '';
    });
  });

  it('lists the signed-in user’s own employments across companies, read-only', async () => {
    const me = await insertUser(testDb.db);
    const other = await insertUser(testDb.db);
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    const mine = await inTenant(companyA.id, (tx) =>
      insertEmployee(tx, companyA.id, { userId: me.id }),
    );
    await inTenant(companyB.id, (tx) => insertEmployee(tx, companyB.id, { userId: me.id }));
    await inTenant(companyA.id, (tx) => insertEmployee(tx, companyA.id, { userId: other.id }));

    const seen = await asUser(me.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx.select({ userId: employees.userId, companyId: employees.companyId }).from(employees),
      ),
    );
    expect(seen.every((row) => row.userId === me.id)).toBe(true);
    expect(seen.map((row) => row.companyId).sort()).toEqual([companyA.id, companyB.id].sort());

    const update = await asUser(me.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .update(employees)
          .set({ workArrangement: 'remote' })
          .where(eq(employees.id, mine))
          .returning({ id: employees.id }),
      ),
    );
    expect(update).toEqual([]);
    const insert = asUser(me.id, () =>
      testDb.dbContext.withSelf((tx) => insertEmployee(tx, companyA.id, { userId: me.id })),
    );
    expect(await sqlStateOf(insert)).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses to delete employment history', async () => {
    const company = await insertCompany(testDb.db);
    const id = await inTenant(company.id, (tx) => insertEmployee(tx, company.id));
    const remove = inTenant(company.id, (tx) => tx.delete(employees).where(eq(employees.id, id)));
    expect(await sqlStateOf(remove)).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('rejects references to another company with composite foreign keys', async () => {
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    const foreign = await inTenant(companyB.id, async (tx) => {
      const [department] = await tx
        .insert(departments)
        .values({
          companyId: companyB.id,
          name: 'Foreign',
          code: `F-${uniqueSuffix(6)}`.toUpperCase(),
        })
        .returning({ id: departments.id });
      const [location] = await tx
        .insert(workLocations)
        .values({
          companyId: companyB.id,
          name: 'Foreign',
          code: `F-${uniqueSuffix(6)}`.toUpperCase(),
          latitude: 0,
          longitude: 0,
          timezone: 'Asia/Jakarta',
        })
        .returning({ id: workLocations.id });
      return {
        departmentId: department?.id ?? '',
        workLocationId: location?.id ?? '',
        employeeId: await insertEmployee(tx, companyB.id),
        positionId: await insertPosition(tx, companyB.id),
      };
    });
    for (const values of [
      { departmentId: foreign.departmentId },
      { workLocationId: foreign.workLocationId },
      { managerEmployeeId: foreign.employeeId },
    ]) {
      expect(
        await sqlStateOf(inTenant(companyA.id, (tx) => insertEmployee(tx, companyA.id, values))),
        JSON.stringify(Object.keys(values)),
      ).toBe(FOREIGN_KEY_VIOLATION);
    }
    const local = await inTenant(companyA.id, (tx) => insertEmployee(tx, companyA.id));
    const crossPosition = inTenant(companyA.id, (tx) =>
      tx.insert(employeePositions).values({
        companyId: companyA.id,
        employeeId: local,
        positionId: foreign.positionId,
        startDate: '2026-01-05',
      }),
    );
    expect(await sqlStateOf(crossPosition)).toBe(FOREIGN_KEY_VIOLATION);
    const crossHead = inTenant(companyA.id, (tx) =>
      tx.insert(departments).values({
        companyId: companyA.id,
        name: 'Headed',
        code: `H-${uniqueSuffix(6)}`.toUpperCase(),
        headEmployeeId: foreign.employeeId,
      }),
    );
    expect(await sqlStateOf(crossHead)).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('keeps users.active_employment_count in step with active employments', async () => {
    const person = await insertUser(testDb.db);
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    const count = async () =>
      (await testDb.db.select().from(users).where(eq(users.id, person.id)))[0]
        ?.activeEmploymentCount;
    const inA = await inTenant(companyA.id, (tx) =>
      insertEmployee(tx, companyA.id, { userId: person.id }),
    );
    await inTenant(companyB.id, (tx) => insertEmployee(tx, companyB.id, { userId: person.id }));
    expect(await count()).toBe(2);
    await inTenant(companyA.id, (tx) =>
      tx
        .update(employees)
        .set({ status: 'ended', endDate: '2026-06-30', endReason: 'resigned' })
        .where(and(eq(employees.companyId, companyA.id), eq(employees.id, inA))),
    );
    expect(await count()).toBe(1);
    // An update that keeps the status does not count twice.
    await inTenant(companyA.id, (tx) =>
      tx.execute(sql`update employees set employment_type = 'contract' where id = ${inA}`),
    );
    expect(await count()).toBe(1);
    // A second active employment in the same company is refused.
    const twice = inTenant(companyB.id, (tx) =>
      insertEmployee(tx, companyB.id, { userId: person.id }),
    );
    expect(await sqlStateOf(twice)).toBe('23505');
  });
});

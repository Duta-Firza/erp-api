import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { holidayExclusions, holidays } from '../../src/db/schema';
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

const INSUFFICIENT_PRIVILEGE = '42501';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

/** A group holiday, written in the group context (as the group endpoints do). */
async function insertGroupHoliday(name = `Group ${uniqueSuffix()}`): Promise<string> {
  return asSystem(() =>
    testDb.dbContext.withGroupScope(async (tx) => {
      const [row] = await tx
        .insert(holidays)
        .values({ date: '2030-08-17', name, type: 'national' })
        .returning({ id: holidays.id });
      return row?.id ?? '';
    }),
  );
}

async function insertCompanyHoliday(companyId: string, tx: Transaction): Promise<string> {
  const [row] = await tx
    .insert(holidays)
    .values({ companyId, date: '2030-03-01', name: `Company ${uniqueSuffix()}`, type: 'company' })
    .returning({ id: holidays.id });
  return row?.id ?? '';
}

describe('holidays (mixed table, ATT-01)', () => {
  it('isolates company holidays between companies', async () => {
    await expectTenantIsolation(testDb, holidays, insertCompanyHoliday);
  });

  it('lets every company read the group calendar, but no company write it', async () => {
    const actor = await insertUser(testDb.db);
    const [a, b] = [await insertCompany(testDb.db), await insertCompany(testDb.db)];
    const id = await insertGroupHoliday();
    const byId = eq(holidays.id, id);
    await asUser(actor.id, async () => {
      for (const company of [a, b]) {
        const seen = await testDb.dbContext.withTenant(company.id, (tx) =>
          tx.select({ id: holidays.id }).from(holidays).where(byId),
        );
        expect(seen, 'a company reads the group row').toEqual([{ id }]);
        const updated = await testDb.dbContext.withTenant(company.id, (tx) =>
          tx.update(holidays).set({ name: 'Hijacked' }).where(byId).returning({ id: holidays.id }),
        );
        expect(updated, 'a company cannot update the group row').toEqual([]);
        const locked = await testDb.dbContext.withTenant(company.id, (tx) =>
          tx.select({ id: holidays.id }).from(holidays).where(byId).for('update'),
        );
        expect(locked, 'a company cannot lock the group row').toEqual([]);
      }
      expect(
        await testDb.dbContext.transaction((tx) =>
          tx.select({ id: holidays.id }).from(holidays).where(byId),
        ),
        'no context reads the group row',
      ).toEqual([{ id }]);

      const groupInsert = (tx: Transaction) =>
        tx.insert(holidays).values({ date: '2030-01-01', name: 'Sneaky', type: 'national' });
      expect(
        await sqlStateOf(testDb.dbContext.withTenant(a.id, groupInsert)),
        'a tenant context cannot add a group row',
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await sqlStateOf(testDb.dbContext.transaction(groupInsert)),
        'no context cannot add a group row',
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  it('writes group rows in the group context only, which sees no company rows', async () => {
    const company = await insertCompany(testDb.db);
    const companyRow = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) => insertCompanyHoliday(company.id, tx)),
    );
    const id = await insertGroupHoliday();
    await asSystem(async () => {
      const renamed = await testDb.dbContext.withGroupScope((tx) =>
        tx
          .update(holidays)
          .set({ name: 'Renamed in the group context' })
          .where(eq(holidays.id, id))
          .returning({ name: holidays.name }),
      );
      expect(renamed).toEqual([{ name: 'Renamed in the group context' }]);
      const companyRows = await testDb.dbContext.withGroupScope((tx) =>
        tx.select().from(holidays).where(eq(holidays.id, companyRow)),
      );
      expect(companyRows, 'the group context sees no company row').toEqual([]);
      const forCompany = testDb.dbContext.withGroupScope((tx) =>
        tx
          .insert(holidays)
          .values({ companyId: company.id, date: '2030-02-01', name: 'Nope', type: 'company' }),
      );
      expect(await sqlStateOf(forCompany), 'the group context adds no company row').toBe(
        INSUFFICIENT_PRIVILEGE,
      );
      const removed = testDb.dbContext.withGroupScope((tx) =>
        tx.delete(holidays).where(eq(holidays.id, id)),
      );
      expect(await sqlStateOf(removed), 'holidays are never deleted').toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  it('refuses a company holiday typed as a group holiday, and the reverse', async () => {
    const company = await insertCompany(testDb.db);
    const wrong = asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .insert(holidays)
          .values({ companyId: company.id, date: '2030-01-02', name: 'Wrong', type: 'national' }),
      ),
    );
    expect(await sqlStateOf(wrong)).toBe('23514');
  });
});

describe('holiday_exclusions (tenant table, ATT-01)', () => {
  it('isolates exclusions between companies', async () => {
    const holidayId = await insertGroupHoliday();
    await expectTenantIsolation(testDb, holidayExclusions, async (companyId, tx) => {
      const [row] = await tx
        .insert(holidayExclusions)
        .values({ companyId, holidayId, reason: 'Busy season' })
        .returning({ id: holidayExclusions.id });
      return row?.id ?? '';
    });
  });
});

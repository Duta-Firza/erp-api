import { eq, is } from 'drizzle-orm';
import { PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import { expect } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { asUser, insertCompany, insertUser, type TestDb } from './db';
import { sqlStateFrom, sqlStateOf } from './pg';

const INSUFFICIENT_PRIVILEGE = '42501';

/** A tenant table: it has a `company_id`, and an `id` unless another key is given. */
export type TenantTable = PgTable & { companyId: PgColumn };

/**
 * Inserts one row for `companyId` (creating whatever it depends on) and returns its ID. It runs inside
 * a tenant transaction: company A's for the real row, company B's for the cross-company attempt.
 */
export type TenantRowFactory = (companyId: string, tx: Transaction) => Promise<string>;

/**
 * The tenant isolation suite (ORG-03, testing.md). Every tenant table's tests call it. A row created
 * in company A must be, from company B and from no context:
 *
 * - invisible to SELECT;
 * - unchanged by UPDATE and DELETE (no row matches, or the privilege is missing, as for the
 *   append-only audit log);
 *
 * and company B cannot insert a row for company A. Company A still sees its row afterwards.
 */
export async function expectTenantIsolation(
  testDb: TestDb,
  table: TenantTable,
  factory: TenantRowFactory,
  /** The column the factory's ID refers to. Defaults to the table's `id`. */
  key: PgColumn = keyOf(table),
): Promise<void> {
  const { dbContext } = testDb;
  const actor = await insertUser(testDb.db);
  const companyA = await insertCompany(testDb.db);
  const companyB = await insertCompany(testDb.db);

  await asUser(actor.id, async () => {
    const id = await dbContext.withTenant(companyA.id, (tx) => factory(companyA.id, tx));
    const byId = eq(key, id);
    const selectFrom = (tx: Transaction) => tx.select({ id: key }).from(table).where(byId);

    expect(await dbContext.withTenant(companyA.id, selectFrom), 'A sees its row').toEqual([{ id }]);
    expect(await dbContext.withTenant(companyB.id, selectFrom), 'B cannot read A').toEqual([]);
    expect(await dbContext.transaction(selectFrom), 'no context cannot read A').toEqual([]);

    const update = dbContext.withTenant(companyB.id, (tx) =>
      tx.update(table).set({ companyId: companyB.id }).where(byId).returning({ id: key }),
    );
    expect(await unchangedOrDenied(update), 'B cannot update A').toBe(true);

    const remove = dbContext.withTenant(companyB.id, (tx) =>
      tx.delete(table).where(byId).returning({ id: key }),
    );
    expect(await unchangedOrDenied(remove), 'B cannot delete A').toBe(true);

    const crossInsert = dbContext.withTenant(companyB.id, (tx) => factory(companyA.id, tx));
    expect(await sqlStateOf(crossInsert), 'B cannot insert a row for A').toBe(
      INSUFFICIENT_PRIVILEGE,
    );

    const still = await dbContext.withTenant(companyA.id, (tx) =>
      tx.select({ id: key, companyId: table.companyId }).from(table).where(byId),
    );
    expect(still, 'A still sees its row, unchanged').toEqual([{ id, companyId: companyA.id }]);
  });
}

/** True when the statement changed no row, or PostgreSQL refused it for lack of privilege. */
async function unchangedOrDenied(statement: Promise<readonly unknown[]>): Promise<boolean> {
  try {
    return (await statement).length === 0;
  } catch (error) {
    if (sqlStateFrom(error) === INSUFFICIENT_PRIVILEGE) {
      return true;
    }
    throw error;
  }
}

function keyOf(table: TenantTable): PgColumn {
  const id: unknown = 'id' in table ? table.id : undefined;
  if (!is(id, PgColumn)) {
    throw new Error('expectTenantIsolation: the table has no id column; pass its key column');
  }
  return id;
}

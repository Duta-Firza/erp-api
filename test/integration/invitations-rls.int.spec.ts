import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { invitations } from '../../src/db/schema';
import {
  asSystem,
  asUser,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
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

/** A `notified` invitation (no token needed). */
async function insertInvitation(tx: Transaction, companyId: string, userId?: string) {
  const user = userId ?? (await insertUser(tx)).id;
  const [row] = await tx
    .insert(invitations)
    .values({ companyId, userId: user, email: `${user}@example.test`, status: 'notified' })
    .returning({ id: invitations.id });
  return row?.id ?? '';
}

describe('invitations RLS (IAM-03)', () => {
  it('isolates tenants', async () => {
    await expectTenantIsolation(testDb, invitations, (companyId, tx) =>
      insertInvitation(tx, companyId),
    );
  });

  it('lets a user read only their own invitations across companies, read-only', async () => {
    const person = await insertUser(testDb.db);
    const other = await insertUser(testDb.db);
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    const ids = await asSystem(async () => [
      await testDb.dbContext.withTenant(companyA.id, (tx) =>
        insertInvitation(tx, companyA.id, person.id),
      ),
      await testDb.dbContext.withTenant(companyB.id, (tx) =>
        insertInvitation(tx, companyB.id, person.id),
      ),
      await testDb.dbContext.withTenant(companyB.id, (tx) =>
        insertInvitation(tx, companyB.id, other.id),
      ),
    ]);

    const own = await asUser(person.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .select({ id: invitations.id })
          .from(invitations)
          .where(eq(invitations.userId, person.id)),
      ),
    );
    expect(own.map((row) => row.id).sort()).toEqual([ids[0], ids[1]].sort());

    // The explicit user of a token-proven caller (activation) sees the same rows, nothing else.
    const all = await testDb.dbContext.withSelf(
      (tx) => tx.select({ id: invitations.id }).from(invitations),
      { userId: person.id },
    );
    expect(all.map((row) => row.id).sort()).toEqual([ids[0], ids[1]].sort());

    const update = asUser(person.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .update(invitations)
          .set({ status: 'revoked', revokedAt: new Date() })
          .where(eq(invitations.id, ids[0] ?? ''))
          .returning({ id: invitations.id }),
      ),
    );
    expect(await update).toEqual([]);
  });

  it('never lets the app delete an invitation', async () => {
    const company = await insertCompany(testDb.db);
    const id = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) => insertInvitation(tx, company.id)),
    );
    const remove = asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx.delete(invitations).where(eq(invitations.id, id)),
      ),
    );
    expect(await sqlStateOf(remove)).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

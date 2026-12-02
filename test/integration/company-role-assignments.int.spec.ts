import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { companyRoleAssignments, roles } from '../../src/db/schema';
import {
  asUser,
  createTestDb,
  grantCompanyRole,
  insertCompany,
  insertUser,
  syncCatalog,
  type TestDb,
} from '../support/db';
import { sqlStateOf } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

const INSUFFICIENT_PRIVILEGE = '42501';

describe('company_role_assignments RLS (IAM-05, ADR 0009)', () => {
  let testDb: TestDb;
  let hrAdminRoleId: string;

  beforeAll(async () => {
    testDb = createTestDb(inject('databaseUrl'));
    await syncCatalog(testDb);
    const [role] = await testDb.db.select().from(roles).where(eq(roles.code, 'hr_admin'));
    hrAdminRoleId = role?.id ?? '';
  });

  afterAll(async () => {
    await testDb.close();
  });

  it('isolates tenants (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, companyRoleAssignments, async (companyId, tx) => {
      const user = await insertUser(tx);
      const [row] = await tx
        .insert(companyRoleAssignments)
        .values({ companyId, userId: user.id, roleId: hrAdminRoleId })
        .returning({ id: companyRoleAssignments.id });
      return row?.id ?? '';
    });
  });

  it('shows a user only their own rows, across companies, in the self context', async () => {
    const me = await insertUser(testDb.db);
    const other = await insertUser(testDb.db);
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    await grantCompanyRole(testDb, companyA.id, me.id, 'company_admin');
    await grantCompanyRole(testDb, companyB.id, me.id, 'hr_admin');
    await grantCompanyRole(testDb, companyA.id, other.id, 'hr_admin');

    const seen = await asUser(me.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .select({
            companyId: companyRoleAssignments.companyId,
            userId: companyRoleAssignments.userId,
          })
          .from(companyRoleAssignments),
      ),
    );
    expect(seen.every((row) => row.userId === me.id)).toBe(true);
    expect(seen.map((row) => row.companyId).sort()).toEqual([companyA.id, companyB.id].sort());
  });

  it('is read-only in the self context', async () => {
    const me = await insertUser(testDb.db);
    const company = await insertCompany(testDb.db);
    const assignmentId = await grantCompanyRole(testDb, company.id, me.id, 'hr_admin');

    await asUser(me.id, async () => {
      const update = await testDb.dbContext.withSelf((tx) =>
        tx
          .update(companyRoleAssignments)
          .set({ roleId: hrAdminRoleId })
          .where(eq(companyRoleAssignments.id, assignmentId))
          .returning({ id: companyRoleAssignments.id }),
      );
      expect(update).toEqual([]);
      const remove = await testDb.dbContext.withSelf((tx) =>
        tx
          .delete(companyRoleAssignments)
          .where(eq(companyRoleAssignments.id, assignmentId))
          .returning({ id: companyRoleAssignments.id }),
      );
      expect(remove).toEqual([]);
      expect(
        await sqlStateOf(
          testDb.dbContext.withSelf((tx) =>
            tx
              .insert(companyRoleAssignments)
              .values({ companyId: company.id, userId: me.id, roleId: hrAdminRoleId }),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });
    const [still] = await asUser(me.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx.select().from(companyRoleAssignments).where(eq(companyRoleAssignments.id, assignmentId)),
      ),
    );
    expect(still?.id).toBe(assignmentId);
  });

  it('shows nothing without a context', async () => {
    expect(await testDb.db.select().from(companyRoleAssignments)).toEqual([]);
  });
});

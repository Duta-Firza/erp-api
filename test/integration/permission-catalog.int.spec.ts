import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs, permissions, rolePermissions, roles } from '../../src/db/schema';
import {
  PERMISSION_CODES,
  rolePermissions as permissionsOfRole,
  ROLE_CODES,
} from '../../src/iam/access/permission-catalog';
import { PermissionCatalogSync } from '../../src/iam/access/permission-catalog-sync';
import { AuditService } from '../../src/platform/audit/audit.service';
import { asSystem, createTestDb, type TestDb } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';

describe('permission catalog sync (IAM-05)', () => {
  let database: IsolatedDatabase;
  let testDb: TestDb;

  beforeAll(async () => {
    // Own database: the test starts from an empty catalog and counts sync audit entries.
    database = await createIsolatedDatabase();
    testDb = createTestDb(database.appUrl, 8);
  });

  afterAll(async () => {
    await testDb.close();
    await database.drop();
  });

  const syncer = () =>
    new PermissionCatalogSync(testDb.dbContext, new AuditService(testDb.dbContext));

  const syncEntries = () =>
    asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.entityType, 'permission_catalog'))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );

  it('fills the empty tables once, safely under concurrent starts', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => syncer().sync()));
    const withChanges = results.filter((result) => result.addedPermissions.length > 0);
    expect(withChanges).toHaveLength(1);
    expect(withChanges[0]?.addedPermissions.sort()).toEqual(PERMISSION_CODES);
    expect(withChanges[0]?.addedRoles.sort()).toEqual([...ROLE_CODES].sort());

    const stored = await testDb.db.select().from(permissions);
    expect(stored.map((row) => row.code).sort()).toEqual(PERMISSION_CODES);
    expect(stored.find((row) => row.code === 'org.company.create')).toMatchObject({
      module: 'org',
      scope: 'group',
      description: 'Create companies',
      deprecatedAt: null,
    });
    const roleRows = await testDb.db.select().from(roles);
    expect(roleRows.map((row) => [row.code, row.scope, row.isSystem]).sort()).toEqual([
      ['company_admin', 'company', true],
      ['employee', 'company', true],
      ['group_super_admin', 'group', true],
      ['hr_admin', 'company', true],
    ]);

    const entries = await syncEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actorType: 'system', action: 'sync', companyId: null });
  });

  it('maps company roles and leaves the wildcard role without rows', async () => {
    const mapped = await testDb.db
      .select({ role: roles.code, permission: rolePermissions.permissionCode })
      .from(rolePermissions)
      .innerJoin(roles, eq(roles.id, rolePermissions.roleId));
    const byRole = (code: string) =>
      mapped
        .filter((row) => row.role === code)
        .map((row) => row.permission)
        .sort();
    expect(byRole('group_super_admin')).toEqual([]);
    expect(byRole('hr_admin')).toEqual([...permissionsOfRole('hr_admin')].sort());
    expect(byRole('company_admin')).toEqual([...permissionsOfRole('company_admin')].sort());
    expect(byRole('employee')).toEqual([...permissionsOfRole('employee')].sort());
  });

  it('changes nothing and audits nothing when the tables already match', async () => {
    const result = await syncer().sync();
    expect(Object.values(result).every((list) => list.length === 0)).toBe(true);
    expect(await syncEntries()).toHaveLength(1);
  });

  it('updates changed rows, deprecates removed codes and removes stray mappings', async () => {
    await testDb.db
      .update(permissions)
      .set({ description: 'Old text' })
      .where(eq(permissions.code, 'iam.role.read'));
    await testDb.db.insert(permissions).values({
      code: 'org.legacy_report.read',
      module: 'org',
      scope: 'company',
      description: 'Removed from the catalog',
    });
    const [hrAdmin] = await testDb.db.select().from(roles).where(eq(roles.code, 'hr_admin'));
    await testDb.db
      .insert(rolePermissions)
      .values({ roleId: hrAdmin?.id ?? '', permissionCode: 'org.legacy_report.read' });

    const result = await syncer().sync();
    expect(result.updatedPermissions).toEqual(['iam.role.read']);
    expect(result.deprecatedPermissions).toEqual(['org.legacy_report.read']);
    expect(result.removedRolePermissions).toEqual(['hr_admin:org.legacy_report.read']);

    const rows = await testDb.db
      .select()
      .from(permissions)
      .where(inArray(permissions.code, ['iam.role.read', 'org.legacy_report.read']));
    expect(rows.find((row) => row.code === 'iam.role.read')?.description).toBe(
      'View roles and their permissions',
    );
    // Deprecated, never deleted.
    expect(rows.find((row) => row.code === 'org.legacy_report.read')?.deprecatedAt).toBeInstanceOf(
      Date,
    );

    const entries = await syncEntries();
    expect(entries).toHaveLength(2);
    expect(entries.at(-1)?.metadata).toMatchObject({
      updatedPermissions: ['iam.role.read'],
      deprecatedPermissions: ['org.legacy_report.read'],
    });
  });
});

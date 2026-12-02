import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Pool } from 'pg';
import {
  type RequestContext,
  runWithContext,
  systemContext,
} from '../../src/common/context/request-context';
import { createDatabase, createPool, type Database } from '../../src/db/database.module';
import { DbContext, type DbExecutor } from '../../src/db/db-context';
import {
  type CompanyRow,
  companies,
  companyRoleAssignments,
  groupRoleAssignments,
  roles,
  type UserRow,
  users,
} from '../../src/db/schema';
import type { RoleCode } from '../../src/iam/access/permission-catalog';
import { PermissionCatalogSync } from '../../src/iam/access/permission-catalog-sync';
import { AuditService } from '../../src/platform/audit/audit.service';

export interface TestDb {
  readonly pool: Pool;
  readonly db: Database;
  readonly dbContext: DbContext;
  readonly close: () => Promise<void>;
}

/** Drizzle and a `DbContext` on a small pool, outside Nest. */
export function createTestDb(url: string, max = 4): TestDb {
  const pool = createPool(url, 'erp-api-test');
  pool.options.max = max;
  const db = createDatabase(pool);
  return { pool, db, dbContext: new DbContext(db), close: () => pool.end() };
}

/** A short random suffix for unique test data. */
export function uniqueSuffix(length = 8): string {
  return randomBytes(length).toString('hex').slice(0, length);
}

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}.${uniqueSuffix()}@example.test`;
}

/** A valid, unused-looking company code: `T` and 7 random characters. */
export function uniqueCompanyCode(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = randomBytes(7);
  return `T${Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')}`;
}

/** A request context for a signed-in user. */
export function userContext(
  userId: string,
  options: { groupScopeGranted?: boolean; requestId?: string } = {},
): RequestContext {
  return {
    requestId: options.requestId ?? `test-${uniqueSuffix()}`,
    ip: '203.0.113.7',
    userAgent: 'vitest',
    actor: { type: 'user', userId, sessionId: null },
    tenant: null,
    groupScopeGranted: options.groupScopeGranted ?? false,
  };
}

export function asUser<T>(
  userId: string,
  fn: () => Promise<T>,
  options?: { groupScopeGranted?: boolean },
): Promise<T> {
  return runWithContext(userContext(userId, options), fn);
}

export function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(systemContext('test'), fn);
}

/** Inserts a user directly (group-scoped table, no context needed). */
export async function insertUser(
  db: DbExecutor,
  values: Partial<typeof users.$inferInsert> = {},
): Promise<UserRow> {
  const [row] = await db
    .insert(users)
    .values({ email: uniqueEmail(), fullName: 'Test User', ...values })
    .returning();
  if (row === undefined) {
    throw new Error('insert into users returned nothing');
  }
  return row;
}

/** Inserts a company directly (group-scoped table, no context needed). */
export async function insertCompany(
  db: DbExecutor,
  values: Partial<typeof companies.$inferInsert> = {},
): Promise<CompanyRow> {
  const code = values.code ?? uniqueCompanyCode();
  const [row] = await db
    .insert(companies)
    .values({
      code,
      legalName: `PT Test ${code}`,
      displayName: `Test ${code}`,
      defaultTimezone: 'Asia/Jakarta',
      ...values,
    })
    .returning();
  if (row === undefined) {
    throw new Error('insert into companies returned nothing');
  }
  return row;
}

/** Syncs the permission catalog into the test database (the API does it at startup). */
export async function syncCatalog(testDb: TestDb): Promise<void> {
  await asSystem(() =>
    new PermissionCatalogSync(testDb.dbContext, new AuditService(testDb.dbContext)).sync(),
  );
}

/** Gives a user a group role directly. The catalog must be synced. */
export async function grantGroupRole(
  db: DbExecutor,
  userId: string,
  code: RoleCode = 'group_super_admin',
): Promise<void> {
  const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.code, code));
  if (role === undefined) {
    throw new Error(`role ${code} is missing: sync the catalog first`);
  }
  await db.insert(groupRoleAssignments).values({ userId, roleId: role.id });
}

/** Gives a user a company role directly, in that company's tenant context. */
export async function grantCompanyRole(
  testDb: TestDb,
  companyId: string,
  userId: string,
  code: RoleCode = 'company_admin',
): Promise<string> {
  const [role] = await testDb.db.select({ id: roles.id }).from(roles).where(eq(roles.code, code));
  if (role === undefined) {
    throw new Error(`role ${code} is missing: sync the catalog first`);
  }
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .insert(companyRoleAssignments)
        .values({ companyId, userId, roleId: role.id })
        .returning({ id: companyRoleAssignments.id });
      return row?.id ?? '';
    }),
  );
}

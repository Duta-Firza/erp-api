import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  cliContext,
  type RequestContext,
  runWithContext,
  systemContext,
} from '../../src/common/context/request-context';
import { type AuditLogRow, auditLogs } from '../../src/db/schema';
import { AuditService } from '../../src/platform/audit/audit.service';
import { diffChanges } from '../../src/platform/audit/audit-changes';
import {
  asSystem,
  asUser,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
  uniqueSuffix,
  userContext,
} from '../support/db';
import { sqlStateOf } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

const INSUFFICIENT_PRIVILEGE = '42501';

describe('AuditService (PLT-01)', () => {
  let testDb: TestDb;
  let audit: AuditService;
  let userId: string;
  let companyId: string;

  beforeAll(async () => {
    testDb = createTestDb(inject('databaseUrl'));
    audit = new AuditService(testDb.dbContext);
    userId = (await insertUser(testDb.db)).id;
    companyId = (await insertCompany(testDb.db)).id;
  });

  afterAll(async () => {
    await testDb.close();
  });

  /** Reads entries through the group context, the only context that sees every row. */
  function entriesFor(entityId: string): Promise<AuditLogRow[]> {
    return asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx.select().from(auditLogs).where(eq(auditLogs.entityId, entityId)),
      ),
    );
  }

  it('commits the entry with its transaction', async () => {
    const entityId = `commit-${uniqueSuffix()}`;
    const context: RequestContext = {
      ...userContext(userId, { requestId: 'req-commit' }),
      ip: '2001:db8::1',
      userAgent: 'Mozilla/5.0',
    };
    await runWithContext(context, () =>
      testDb.dbContext.transaction(() =>
        audit.record({
          entityType: 'group_settings',
          entityId,
          action: 'update',
          changes: diffChanges({ name: 'A' }, { name: 'B' }),
          metadata: { reason: 'test' },
        }),
      ),
    );

    const [entry] = await entriesFor(entityId);
    expect(entry).toMatchObject({
      actorType: 'user',
      actorUserId: userId,
      companyId: null,
      entityType: 'group_settings',
      entityId,
      action: 'update',
      changes: { name: { from: 'A', to: 'B' } },
      metadata: { reason: 'test' },
      requestId: 'req-commit',
      ip: '2001:db8::1',
      userAgent: 'Mozilla/5.0',
    });
    expect(entry?.occurredAt).toBeInstanceOf(Date);
  });

  it('rolls the entry back with its transaction', async () => {
    const entityId = `rollback-${uniqueSuffix()}`;
    await expect(
      asUser(userId, () =>
        testDb.dbContext.transaction(async () => {
          await audit.record({ entityType: 'company', entityId, action: 'create' });
          throw new Error('the change failed after the audit entry');
        }),
      ),
    ).rejects.toThrow('the change failed');
    expect(await entriesFor(entityId)).toEqual([]);
  });

  it('must run inside the caller transaction and a context', async () => {
    await expect(
      asUser(userId, () => audit.record({ entityType: 'company', action: 'create' })),
    ).rejects.toThrow(/inside a DbContext transaction/);
    await expect(
      testDb.dbContext.transaction(() => audit.record({ entityType: 'company', action: 'create' })),
    ).rejects.toThrow(/request, job or CLI context/);
  });

  it('refuses an anonymous actor unless the entry names the user', async () => {
    const anonymous: RequestContext = { ...userContext(userId), actor: { type: 'anonymous' } };
    await expect(
      runWithContext(anonymous, () =>
        testDb.dbContext.transaction(() => audit.record({ entityType: 'user', action: 'login' })),
      ),
    ).rejects.toThrow(/needs an actor/);

    const entityId = `login-${uniqueSuffix()}`;
    await runWithContext(anonymous, () =>
      testDb.dbContext.transaction(() =>
        audit.record({ entityType: 'user', entityId, action: 'login_failed', actorUserId: userId }),
      ),
    );
    expect((await entriesFor(entityId))[0]).toMatchObject({
      actorType: 'user',
      actorUserId: userId,
    });
  });

  it.each([
    ['system', systemContext('iam.sessions.purge')],
    ['cli', cliContext('bootstrap')],
  ] as const)('records actor_type %s for jobs and the CLI', async (actorType, context) => {
    const entityId = `${actorType}-${uniqueSuffix()}`;
    await runWithContext(context, () =>
      testDb.dbContext.transaction(() =>
        audit.record({ entityType: 'session', entityId, action: 'purge' }),
      ),
    );
    expect((await entriesFor(entityId))[0]).toMatchObject({
      actorType,
      actorUserId: null,
      requestId: null,
      ip: null,
    });
  });

  it('takes the company from the tenant context, or null when asked', async () => {
    const tenantId = `tenant-${uniqueSuffix()}`;
    const groupId = `group-${uniqueSuffix()}`;
    await asUser(userId, () =>
      testDb.dbContext.withTenant(companyId, async () => {
        await audit.record({ entityType: 'tenant', entityId: tenantId, action: 'access' });
        await audit.record({
          entityType: 'company',
          entityId: groupId,
          action: 'update',
          companyId: null,
        });
      }),
    );
    expect((await entriesFor(tenantId))[0]?.companyId).toBe(companyId);
    expect((await entriesFor(groupId))[0]?.companyId).toBeNull();
  });

  it('truncates long user agents to 500 characters', async () => {
    const entityId = `ua-${uniqueSuffix()}`;
    const context = { ...userContext(userId), userAgent: 'x'.repeat(500) };
    await runWithContext(context, () =>
      testDb.dbContext.transaction(() =>
        audit.record({ entityType: 'user', entityId, action: 'login' }),
      ),
    );
    expect((await entriesFor(entityId))[0]?.userAgent).toHaveLength(500);
  });

  it('refuses entity types and actions that are not snake_case', async () => {
    await expect(
      asUser(userId, () =>
        testDb.dbContext.transaction(() =>
          audit.record({ entityType: 'Company', action: 'create' }),
        ),
      ),
    ).rejects.toThrow(/snake_case/);
  });
});

describe('audit_logs privileges and policies', () => {
  let testDb: TestDb;
  let userId: string;
  let companyA: string;
  let companyB: string;

  beforeAll(async () => {
    testDb = createTestDb(inject('databaseUrl'));
    userId = (await insertUser(testDb.db)).id;
    companyA = (await insertCompany(testDb.db)).id;
    companyB = (await insertCompany(testDb.db)).id;
  });

  afterAll(async () => {
    await testDb.close();
  });

  const probe = (companyId: string | null) => ({
    actorType: 'system' as const,
    companyId,
    entityType: 'privilege_probe',
    action: 'probe',
  });

  it('refuses UPDATE and DELETE for erp_app, in every context', async () => {
    const { dbContext } = testDb;
    await asSystem(() =>
      dbContext.withTenant(companyA, (tx) => tx.insert(auditLogs).values(probe(companyA))),
    );
    const update = sql`update audit_logs set action = 'tampered' where entity_type = 'privilege_probe'`;
    const remove = sql`delete from audit_logs where entity_type = 'privilege_probe'`;

    for (const statement of [update, remove]) {
      expect(await sqlStateOf(testDb.db.execute(statement))).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await sqlStateOf(
          asSystem(() => dbContext.withTenant(companyA, (tx) => tx.execute(statement))),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await sqlStateOf(asSystem(() => dbContext.withGroupScope((tx) => tx.execute(statement)))),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    expect(await sqlStateOf(testDb.db.execute(sql`truncate audit_logs`))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it('accepts group-level entries from every context', async () => {
    const { dbContext } = testDb;
    const insert = (tx: Parameters<Parameters<typeof dbContext.transaction>[0]>[0]) =>
      tx.insert(auditLogs).values(probe(null));
    await asUser(
      userId,
      async () => {
        await dbContext.transaction(insert);
        await dbContext.withTenant(companyA, insert);
        await dbContext.withSelf(insert);
        await dbContext.withGroupScope(insert);
      },
      { groupScopeGranted: true },
    );
  });

  it('refuses entries for another company from a tenant context, and outside tenant and group contexts', async () => {
    const { dbContext } = testDb;
    const forA = probe(companyA);
    expect(
      await sqlStateOf(
        asSystem(() => dbContext.withTenant(companyB, (tx) => tx.insert(auditLogs).values(forA))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await sqlStateOf(testDb.db.insert(auditLogs).values(forA))).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await sqlStateOf(dbContext.transaction((tx) => tx.insert(auditLogs).values(forA)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await sqlStateOf(
        asUser(userId, () => dbContext.withSelf((tx) => tx.insert(auditLogs).values(forA))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('accepts entries for any company from the group context (ADR 0009 amendment)', async () => {
    const { dbContext } = testDb;
    const id = randomUUID();
    await asSystem(() =>
      dbContext.withGroupScope((tx) =>
        tx.insert(auditLogs).values({ ...probe(companyA), id, entityType: 'group_insert_probe' }),
      ),
    );
    // Company A sees it in its tenant context; company B does not.
    const select = (tx: Parameters<Parameters<typeof dbContext.transaction>[0]>[0]) =>
      tx.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.id, id));
    expect(await asSystem(() => dbContext.withTenant(companyA, select))).toEqual([{ id }]);
    expect(await asSystem(() => dbContext.withTenant(companyB, select))).toEqual([]);
  });

  it('isolates tenants (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, auditLogs, async (companyId, tx) => {
      const id = randomUUID();
      await tx.insert(auditLogs).values({ ...probe(companyId), id, entityType: 'isolation_probe' });
      return id;
    });
  });
});

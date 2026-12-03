import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  cliContext,
  runWithContext,
  systemContext,
} from '../../src/common/context/request-context';
import type { DbExecutor } from '../../src/db/db-context';
import { auditLogs } from '../../src/db/schema';
import {
  asSystem,
  asUser,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
} from '../support/db';

interface Settings {
  company: string | null;
  user: string | null;
  scope: string | null;
}

async function readSettings(executor: DbExecutor): Promise<Settings> {
  const result = await executor.execute<{
    company: string | null;
    user: string | null;
    scope: string | null;
  }>(
    sql`select nullif(current_setting('app.company_id', true), '') as company,
               nullif(current_setting('app.user_id', true), '') as user,
               nullif(current_setting('app.scope', true), '') as scope`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('no row');
  }
  return row;
}

const NOTHING: Settings = { company: null, user: null, scope: null };

describe('DbContext (ADR 0009)', () => {
  // One connection, so every transaction reuses the same pooled session.
  let testDb: TestDb;
  let userId: string;
  let companyId: string;

  beforeAll(async () => {
    testDb = createTestDb(inject('databaseUrl'), 1);
    userId = (await insertUser(testDb.db)).id;
    companyId = (await insertCompany(testDb.db)).id;
  });

  afterAll(async () => {
    await testDb.close();
  });

  it('withTenant sets the company and user, transaction-locally', async () => {
    const { dbContext } = testDb;
    const inside = await asUser(userId, () =>
      dbContext.withTenant(companyId, async () => {
        expect(dbContext.current).toEqual({ kind: 'tenant', companyId });
        return readSettings(dbContext.executor);
      }),
    );
    expect(inside).toEqual({ company: companyId, user: userId, scope: null });
    // Same pooled connection, next transaction: nothing is left behind.
    expect(await dbContext.transaction((tx) => readSettings(tx))).toEqual(NOTHING);
    expect(await readSettings(testDb.db)).toEqual(NOTHING);
  });

  it('withTenant leaves the user empty for jobs', async () => {
    const inside = await asSystem(() =>
      testDb.dbContext.withTenant(companyId, (tx) => readSettings(tx)),
    );
    expect(inside).toEqual({ company: companyId, user: null, scope: null });
  });

  it('withSelf sets only the user', async () => {
    const inside = await asUser(userId, () => testDb.dbContext.withSelf((tx) => readSettings(tx)));
    expect(inside).toEqual({ company: null, user: userId, scope: null });
    expect(await testDb.dbContext.transaction((tx) => readSettings(tx))).toEqual(NOTHING);
  });

  it('withGroupScope sets the group scope and the user', async () => {
    const inside = await asUser(
      userId,
      () => testDb.dbContext.withGroupScope((tx) => readSettings(tx)),
      { groupScopeGranted: true },
    );
    expect(inside).toEqual({ company: null, user: userId, scope: 'group' });
    expect(await testDb.dbContext.transaction((tx) => readSettings(tx))).toEqual(NOTHING);
  });

  it('clears the settings after a rollback too', async () => {
    const { dbContext } = testDb;
    await expect(
      asUser(userId, () =>
        dbContext.withTenant(companyId, async () => {
          throw new Error('boom');
        }),
      ),
    ).rejects.toThrow('boom');
    expect(await dbContext.transaction((tx) => readSettings(tx))).toEqual(NOTHING);
  });

  it('refuses the group scope without a group permission check', async () => {
    const { dbContext } = testDb;
    const run = () => dbContext.withGroupScope(async () => 'ran');
    expect(() => run()).toThrow(/group permission check/);
    expect(() => asUser(userId, run)).toThrow(/group permission check/);
    await expect(runWithContext(systemContext('job'), run)).resolves.toBe('ran');
    await expect(runWithContext(cliContext('bootstrap'), run)).resolves.toBe('ran');
  });

  it('needs a signed-in user for the self context', () => {
    expect(() => testDb.dbContext.withSelf(async () => 'x')).toThrow(/signed-in user/);
    expect(() => asSystem(() => testDb.dbContext.withSelf(async () => 'x'))).toThrow(
      /signed-in user/,
    );
  });

  it('refuses a company that is not a UUID', () => {
    expect(() => testDb.dbContext.withTenant("x'; drop table users; --", async () => 1)).toThrow(
      /company UUID/,
    );
  });

  it('joins the active transaction for the same context and refuses a different one', async () => {
    const { dbContext } = testDb;
    await asUser(
      userId,
      () =>
        dbContext.withTenant(companyId, async (outer) => {
          await dbContext.transaction(async (inner) => expect(inner).toBe(outer));
          await dbContext.withTenant(companyId, async (inner) => expect(inner).toBe(outer));
          expect(() => dbContext.withSelf(async () => 1)).toThrow(/inside a tenant transaction/);
          expect(() => dbContext.withGroupScope(async () => 1)).toThrow(
            /inside a tenant transaction/,
          );
          const other = await insertCompany(outer);
          expect(() => dbContext.withTenant(other.id, async () => 1)).toThrow(
            /inside a tenant transaction/,
          );
        }),
      { groupScopeGranted: true },
    );
  });

  it('runs after-commit callbacks once the outermost transaction commits, and drops them on rollback', async () => {
    const { dbContext } = testDb;
    const seen: string[] = [];
    await asSystem(() =>
      dbContext.withTenant(companyId, async () => {
        await dbContext.afterCommit(async () => {
          seen.push(`after:${String(dbContext.current?.kind)}`);
        });
        await dbContext.withTenant(companyId, async () => {
          await dbContext.afterCommit(async () => {
            seen.push('nested');
          });
        });
        seen.push('inside');
      }),
    );
    expect(seen).toEqual(['inside', 'after:undefined', 'nested']);

    seen.length = 0;
    await expect(
      dbContext.transaction(async () => {
        await dbContext.afterCommit(async () => {
          seen.push('never');
        });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    await dbContext.afterCommit(async () => {
      seen.push('now');
    });
    await dbContext.transaction(async () => {
      await dbContext.afterCommit(async () => {
        throw new Error('logged, not thrown');
      });
    });
    expect(seen).toEqual(['now']);
  });

  it('hands out the active transaction and refuses requireTransaction() outside one', async () => {
    const { dbContext } = testDb;
    expect(dbContext.current).toBeUndefined();
    expect(() => dbContext.requireTransaction()).toThrow(/inside a DbContext transaction/);
    await dbContext.transaction(async (tx) => {
      expect(dbContext.requireTransaction()).toBe(tx);
      expect(dbContext.executor).toBe(tx);
      expect(dbContext.current).toEqual({ kind: 'none', companyId: null });
    });
  });
});

describe('row visibility per context on a mixed table (audit_logs)', () => {
  let testDb: TestDb;
  let userId: string;
  let companyA: string;
  let companyB: string;
  const marker = `visibility_${Date.now()}`;

  beforeAll(async () => {
    testDb = createTestDb(inject('databaseUrl'));
    userId = (await insertUser(testDb.db)).id;
    companyA = (await insertCompany(testDb.db)).id;
    companyB = (await insertCompany(testDb.db)).id;
    const row = (companyId: string | null) => ({
      actorType: 'system' as const,
      companyId,
      entityType: marker,
      action: 'probe',
    });
    await asSystem(async () => {
      await testDb.dbContext.withTenant(companyA, (tx) =>
        tx.insert(auditLogs).values(row(companyA)),
      );
      await testDb.dbContext.withTenant(companyB, (tx) =>
        tx.insert(auditLogs).values(row(companyB)),
      );
      await testDb.dbContext.transaction((tx) => tx.insert(auditLogs).values(row(null)));
    });
  });

  afterAll(async () => {
    await testDb.close();
  });

  const companiesSeen = (executor: DbExecutor) =>
    executor
      .select({ companyId: auditLogs.companyId })
      .from(auditLogs)
      .where(sql`${auditLogs.entityType} = ${marker}`)
      .then((rows) => rows.map((row) => row.companyId).sort());

  it('shows nothing without a context (fails closed)', async () => {
    expect(await companiesSeen(testDb.db)).toEqual([]);
    expect(await testDb.dbContext.transaction(companiesSeen)).toEqual([]);
  });

  it('shows nothing in the self context, which audit_logs does not opt into', async () => {
    expect(await asUser(userId, () => testDb.dbContext.withSelf(companiesSeen))).toEqual([]);
  });

  it('shows only the company rows in a tenant context, not group-level rows', async () => {
    expect(
      await asUser(userId, () => testDb.dbContext.withTenant(companyA, companiesSeen)),
    ).toEqual([companyA]);
  });

  it('shows every row in the group context', async () => {
    const seen = await asUser(userId, () => testDb.dbContext.withGroupScope(companiesSeen), {
      groupScopeGranted: true,
    });
    expect(seen).toEqual([companyA, companyB, null].sort());
  });
});

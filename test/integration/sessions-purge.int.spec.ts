import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWithContext, systemContext } from '../../src/common/context/request-context';
import { auditLogs, sessions } from '../../src/db/schema';
import { generateSessionToken, hashSessionToken } from '../../src/iam/sessions/session-token';
import { SessionsService } from '../../src/iam/sessions/sessions.service';
import { AuditService } from '../../src/platform/audit/audit.service';
import { asSystem, createTestDb, insertUser, type TestDb } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { TEST_ENV } from '../support/test-env';

const DAY = 24 * 60 * 60 * 1000;

describe('iam.sessions.purge', () => {
  let database: IsolatedDatabase;
  let testDb: TestDb;
  let service: SessionsService;

  beforeAll(async () => {
    // Own database: the purge deletes across all users and its audit entry counts them.
    database = await createIsolatedDatabase();
    testDb = createTestDb(database.appUrl);
    service = new SessionsService(testDb.dbContext, new AuditService(testDb.dbContext), TEST_ENV);
  });

  afterAll(async () => {
    await testDb.close();
    await database.drop();
  });

  async function insertSession(userId: string, times: { absolute: Date; revokedAt?: Date }) {
    const [row] = await testDb.db
      .insert(sessions)
      .values({
        userId,
        tokenHash: hashSessionToken(generateSessionToken()),
        createdAt: new Date(times.absolute.getTime() - 90 * DAY),
        lastSeenAt: new Date(times.absolute.getTime() - 89 * DAY),
        expiresAt: new Date(times.absolute.getTime() - 60 * DAY),
        absoluteExpiresAt: times.absolute,
        ...(times.revokedAt
          ? { revokedAt: times.revokedAt, revokedReason: 'logout' as const }
          : {}),
      })
      .returning({ id: sessions.id });
    return row?.id ?? '';
  }

  it('deletes sessions that ended more than 30 days ago and audits the count', async () => {
    const user = await insertUser(testDb.db);
    const now = new Date();
    const expiredLongAgo = await insertSession(user.id, {
      absolute: new Date(now.getTime() - 31 * DAY),
    });
    const revokedLongAgo = await insertSession(user.id, {
      absolute: new Date(now.getTime() + 30 * DAY),
      revokedAt: new Date(now.getTime() - 31 * DAY),
    });
    const expiredRecently = await insertSession(user.id, {
      absolute: new Date(now.getTime() - 29 * DAY),
    });
    const revokedRecently = await insertSession(user.id, {
      absolute: new Date(now.getTime() + 30 * DAY),
      revokedAt: new Date(now.getTime() - 1 * DAY),
    });
    const active = await insertSession(user.id, { absolute: new Date(now.getTime() + 60 * DAY) });

    const deleted = await runWithContext(systemContext('iam.sessions.purge'), () =>
      service.purgeExpired(now),
    );
    expect(deleted).toBe(2);

    const remaining = await testDb.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        inArray(sessions.id, [
          expiredLongAgo,
          revokedLongAgo,
          expiredRecently,
          revokedRecently,
          active,
        ]),
      );
    expect(remaining.map((row) => row.id).sort()).toEqual(
      [expiredRecently, revokedRecently, active].sort(),
    );

    const entries = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx.select().from(auditLogs).where(eq(auditLogs.entityType, 'session')),
      ),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        actorType: 'system',
        action: 'purge',
        metadata: expect.objectContaining({ deleted: 2 }),
      }),
    ]);

    // Nothing left to purge: no second audit entry.
    expect(
      await runWithContext(systemContext('iam.sessions.purge'), () => service.purgeExpired(now)),
    ).toBe(0);
  });
});

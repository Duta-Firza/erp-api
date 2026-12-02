import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLogs, invitations, userTokens } from '../../src/db/schema';
import { UserTokensService } from '../../src/iam/accounts/user-tokens.service';
import { generateSessionToken, hashSessionToken } from '../../src/iam/sessions/session-token';
import { AuditService } from '../../src/platform/audit/audit.service';
import { asSystem, createTestDb, insertCompany, insertUser, type TestDb } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';

const DAY = 24 * 60 * 60 * 1000;

describe('iam.tokens.purge', () => {
  let database: IsolatedDatabase;
  let testDb: TestDb;
  let service: UserTokensService;

  beforeAll(async () => {
    // Own database: the purge deletes across all users and its audit entry counts them.
    database = await createIsolatedDatabase();
    testDb = createTestDb(database.appUrl);
    service = new UserTokensService(testDb.dbContext, new AuditService(testDb.dbContext));
  });

  afterAll(async () => {
    await testDb.close();
    await database.drop();
  });

  async function insertToken(
    userId: string,
    values: {
      createdDaysAgo: number;
      expiresDaysAgo: number;
      usedDaysAgo?: number;
      revokedDaysAgo?: number;
    },
  ): Promise<string> {
    const now = Date.now();
    const [row] = await testDb.db
      .insert(userTokens)
      .values({
        userId,
        purpose: 'activation',
        tokenHash: hashSessionToken(generateSessionToken()),
        createdAt: new Date(now - values.createdDaysAgo * DAY),
        expiresAt: new Date(now - values.expiresDaysAgo * DAY),
        ...(values.usedDaysAgo === undefined
          ? {}
          : { usedAt: new Date(now - values.usedDaysAgo * DAY) }),
        ...(values.revokedDaysAgo === undefined
          ? {}
          : { revokedAt: new Date(now - values.revokedDaysAgo * DAY) }),
      })
      .returning({ id: userTokens.id });
    return row?.id ?? '';
  }

  it('deletes tokens used, revoked or expired more than 30 days ago, keeping their invitations', async () => {
    const user = await insertUser(testDb.db);
    const oldUsed = await insertToken(user.id, {
      createdDaysAgo: 40,
      expiresDaysAgo: 33,
      usedDaysAgo: 39,
    });
    const oldRevoked = await insertToken(user.id, {
      createdDaysAgo: 40,
      expiresDaysAgo: -1,
      revokedDaysAgo: 31,
    });
    const oldExpired = await insertToken(user.id, { createdDaysAgo: 45, expiresDaysAgo: 38 });
    const recentUsed = await insertToken(user.id, {
      createdDaysAgo: 10,
      expiresDaysAgo: 3,
      usedDaysAgo: 9,
    });
    const recentExpired = await insertToken(user.id, { createdDaysAgo: 30, expiresDaysAgo: 23 });
    const pending = await insertToken(user.id, { createdDaysAgo: 1, expiresDaysAgo: -6 });

    // An accepted invitation whose (old, used) token is purged keeps its history.
    const company = await insertCompany(testDb.db);
    const [invitation] = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .insert(invitations)
          .values({
            companyId: company.id,
            userId: user.id,
            email: user.email,
            status: 'accepted',
            activationTokenId: oldUsed,
            expiresAt: new Date(Date.now() - 33 * DAY),
            sentAt: new Date(Date.now() - 40 * DAY),
            acceptedAt: new Date(Date.now() - 39 * DAY),
          })
          .returning({ id: invitations.id }),
      ),
    );

    expect(await asSystem(() => service.purgeEnded())).toBe(3);
    const left = await testDb.db
      .select({ id: userTokens.id })
      .from(userTokens)
      .where(
        inArray(userTokens.id, [
          oldUsed,
          oldRevoked,
          oldExpired,
          recentUsed,
          recentExpired,
          pending,
        ]),
      );
    expect(left.map((row) => row.id).sort()).toEqual([recentUsed, recentExpired, pending].sort());

    const [kept] = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .select()
          .from(invitations)
          .where(eq(invitations.id, invitation?.id ?? '')),
      ),
    );
    expect(kept).toMatchObject({ status: 'accepted', activationTokenId: null });

    const audit = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select({ actorType: auditLogs.actorType, metadata: auditLogs.metadata })
          .from(auditLogs)
          .where(eq(auditLogs.entityType, 'user_token')),
      ),
    );
    expect(audit).toEqual([
      { actorType: 'system', metadata: { deleted: 3, cutoff: expect.any(String) } },
    ]);

    // Nothing left to purge: no new audit entry.
    expect(await asSystem(() => service.purgeEnded())).toBe(0);
  });
});

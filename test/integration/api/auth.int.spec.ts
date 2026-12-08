import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { hash } from '@node-rs/argon2';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, sessions, users } from '../../../src/db/schema';
import { hashSessionToken } from '../../../src/iam/sessions/session-token';
import {
  asSession,
  createApiTestApp,
  exhaustedIp,
  type InjectResponse,
  insertUserWithPassword,
  postLogin,
  randomIp,
  sessionTokenFrom,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { asSystem, createTestDb, type TestDb, uniqueEmail } from '../../support/db';

let app: NestFastifyApplication;
let testDb: TestDb;

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await app.close();
  await testDb.close();
});

function codeOf(response: InjectResponse): string {
  return problemSchema.parse(response.json()).code;
}

function auditActions(userId: string): Promise<string[]> {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select({ action: auditLogs.action })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'user'), eq(auditLogs.entityId, userId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  ).then((rows) => rows.map((row) => row.action));
}

async function sessionRow(token: string) {
  const [row] = await testDb.db
    .select()
    .from(sessions)
    .where(eq(sessions.tokenHash, hashSessionToken(token)));
  return row;
}

describe('POST /api/v1/auth/login', () => {
  it('signs in with any letter case and sets the session cookie', async () => {
    const email = uniqueEmail('ayu');
    const user = await insertUserWithPassword(testDb.db, { email, fullName: 'Ayu Lestari' });
    const ip = randomIp();
    const response = await postLogin(app, `  ${email.toUpperCase()} `, TEST_PASSWORD, ip);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'signed_in',
      user: { id: user.id, email, fullName: 'Ayu Lestari', locale: 'id', avatarUrl: null },
    });
    const setCookie = String(response.headers['set-cookie']);
    expect(setCookie).toMatch(
      /^erp_session=[A-Za-z0-9_-]{43}; Max-Age=7776000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );

    const token = sessionTokenFrom(response) ?? '';
    const session = await sessionRow(token);
    expect(session).toMatchObject({ userId: user.id, ip, revokedAt: null });
    // Only the SHA-256 hash is stored.
    expect(session?.tokenHash.toString('base64url')).not.toBe(token);

    const [stored] = await testDb.db.select().from(users).where(eq(users.id, user.id));
    expect(stored?.lastLoginAt).toBeInstanceOf(Date);
    expect(await auditActions(user.id)).toEqual(['login']);
  });

  it('creates a new session on every login (no fixation)', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const first = await signIn(app, user.email);
    const second = await signIn(app, user.email);
    expect(first).not.toBe(second);
    expect((await asSession(app, first, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      200,
    );
    expect((await asSession(app, second, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      200,
    );
  });

  it('answers a wrong password and an unknown email the same way', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const wrong = await postLogin(app, user.email, 'wrong-password-123');
    const unknown = await postLogin(app, uniqueEmail('nobody'), 'wrong-password-123');

    for (const response of [wrong, unknown]) {
      expect(response.statusCode).toBe(401);
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    const strip = (response: InjectResponse) => {
      const { requestId: _requestId, ...rest } = problemSchema.parse(response.json());
      return rest;
    };
    expect(strip(wrong)).toEqual(strip(unknown));
    expect(codeOf(wrong)).toBe('INVALID_CREDENTIALS');
    expect(await auditActions(user.id)).toEqual(['login_failed']);
  });

  it('treats a user without a password like a wrong password', async () => {
    const user = await insertUserWithPassword(testDb.db, { passwordHash: null });
    const response = await postLogin(app, user.email, TEST_PASSWORD);
    expect(response.statusCode).toBe(401);
    expect(codeOf(response)).toBe('INVALID_CREDENTIALS');
  });

  it('refuses a disabled user with 403 for the right password and 401 for a wrong one', async () => {
    const user = await insertUserWithPassword(testDb.db, { status: 'disabled' });
    const right = await postLogin(app, user.email, TEST_PASSWORD);
    expect(right.statusCode).toBe(403);
    expect(codeOf(right)).toBe('ACCOUNT_DISABLED');
    expect(right.headers['set-cookie']).toBeUndefined();

    const wrong = await postLogin(app, user.email, 'wrong-password-123');
    expect(wrong.statusCode).toBe(401);
    expect(codeOf(wrong)).toBe('INVALID_CREDENTIALS');
  });

  it('rehashes a password stored with outdated parameters', async () => {
    const weak = await hash(TEST_PASSWORD, { memoryCost: 4096, timeCost: 1, parallelism: 1 });
    const user = await insertUserWithPassword(testDb.db, { passwordHash: weak });
    await signIn(app, user.email);
    const [stored] = await testDb.db.select().from(users).where(eq(users.id, user.id));
    expect(stored?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(200);
  });
});

describe('login rate limits', () => {
  it('locks an email after 5 failures for 15 minutes, existing or not', async () => {
    const user = await insertUserWithPassword(testDb.db);
    for (const email of [user.email, uniqueEmail('ghost')]) {
      for (let attempt = 0; attempt < 5; attempt++) {
        // Different IPs: the per-email lock must not depend on the IP.
        expect((await postLogin(app, email, 'wrong-password-123')).statusCode).toBe(401);
      }
      const locked = await postLogin(app, email, TEST_PASSWORD);
      expect(locked.statusCode).toBe(429);
      expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
      const retryAfter = Number(locked.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(890);
      expect(retryAfter).toBeLessThanOrEqual(900);
    }
    expect(await auditActions(user.id)).toEqual([
      'login_failed',
      'login_failed',
      'login_failed',
      'login_failed',
      'login_failed',
      'login_locked',
    ]);
  });

  it('resets the email counter after a successful login', async () => {
    const user = await insertUserWithPassword(testDb.db);
    for (let attempt = 0; attempt < 4; attempt++) {
      await postLogin(app, user.email, 'wrong-password-123');
    }
    await signIn(app, user.email);
    for (let attempt = 0; attempt < 4; attempt++) {
      expect((await postLogin(app, user.email, 'wrong-password-123')).statusCode).toBe(401);
    }
    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(200);
  });

  it('blocks an IP after 20 failures for the rest of the window', async () => {
    const ip = exhaustedIp();
    for (let attempt = 0; attempt < 20; attempt++) {
      expect(
        (await postLogin(app, uniqueEmail('spray'), 'wrong-password-123', ip)).statusCode,
      ).toBe(401);
    }
    const user = await insertUserWithPassword(testDb.db);
    const blocked = await postLogin(app, user.email, TEST_PASSWORD, ip);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Another IP is not affected.
    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(200);
  });
});

describe('sessions', () => {
  it('slides the expiry at most once per 5 minutes', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    const created = await sessionRow(token);
    if (created === undefined) {
      throw new Error('no session');
    }

    // A request right after login does not write.
    await asSession(app, token, { method: 'GET', url: '/api/v1/me' });
    expect((await sessionRow(token))?.lastSeenAt).toEqual(created.lastSeenAt);

    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    await testDb.db
      .update(sessions)
      .set({ lastSeenAt: tenMinutesAgo, expiresAt: new Date(Date.now() + 60_000) })
      .where(eq(sessions.id, created.id));
    expect((await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      200,
    );
    const slid = await sessionRow(token);
    expect(slid?.lastSeenAt.getTime()).toBeGreaterThan(tenMinutesAgo.getTime());
    expect(slid?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
    expect(slid?.expiresAt.getTime()).toBeLessThanOrEqual(created.absoluteExpiresAt.getTime());
  });

  it('never slides past the absolute maximum lifetime', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    const absolute = new Date(Date.now() + 60 * 60 * 1000);
    await testDb.db
      .update(sessions)
      .set({
        lastSeenAt: new Date(Date.now() - 600_000),
        expiresAt: absolute,
        absoluteExpiresAt: absolute,
      })
      .where(eq(sessions.tokenHash, hashSessionToken(token)));
    await asSession(app, token, { method: 'GET', url: '/api/v1/me' });
    expect((await sessionRow(token))?.expiresAt).toEqual(absolute);
  });

  it.each([
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
    [
      'past its absolute maximum',
      { absoluteExpiresAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() - 1000) },
    ],
    ['revoked', { revokedAt: new Date(), revokedReason: 'revoked_by_admin' as const }],
  ])('returns 401 for a session that is %s', async (_label, change) => {
    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    await testDb.db
      .update(sessions)
      .set(change)
      .where(eq(sessions.tokenHash, hashSessionToken(token)));
    const response = await asSession(app, token, { method: 'GET', url: '/api/v1/me' });
    expect(response.statusCode).toBe(401);
    expect(codeOf(response)).toBe('UNAUTHENTICATED');
    expect(String(response.headers['set-cookie'])).toMatch(/^erp_session=; Max-Age=0/);
  });

  it('returns 401 for an unknown token and for a disabled user', async () => {
    const unknown = await asSession(app, 'A'.repeat(43), { method: 'GET', url: '/api/v1/me' });
    expect(unknown.statusCode).toBe(401);

    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    await testDb.db.update(users).set({ status: 'disabled' }).where(eq(users.id, user.id));
    expect((await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      401,
    );
  });
});

describe('POST /api/v1/auth/logout', () => {
  it('revokes the session, clears the cookie and invalidates the token', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    const response = await asSession(app, token, { method: 'POST', url: '/api/v1/auth/logout' });
    expect(response.statusCode).toBe(204);
    expect(String(response.headers['set-cookie'])).toMatch(
      /^erp_session=; Max-Age=0; Path=\/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect((await sessionRow(token))?.revokedReason).toBe('logout');
    expect((await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      401,
    );
    expect(await auditActions(user.id)).toEqual(['login', 'logout']);
  });

  it('refuses a logout from another origin', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const token = await signIn(app, user.email);
    const response = await asSession(app, token, {
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: 'https://evil.example' },
    });
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe('ORIGIN_NOT_ALLOWED');
    expect((await sessionRow(token))?.revokedAt).toBeNull();
  });
});

describe('GET /api/v1/me', () => {
  it('returns the profile with the IAM-05 and ORG-03 arrays', async () => {
    const user = await insertUserWithPassword(testDb.db, {
      locale: 'en',
      fullName: 'Budi Santoso',
    });
    const token = await signIn(app, user.email);
    const response = await asSession(app, token, { method: 'GET', url: '/api/v1/me' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: {
        id: user.id,
        email: user.email,
        fullName: 'Budi Santoso',
        locale: 'en',
        avatarUrl: null,
        phone: null,
        showPhoneInDirectory: false,
      },
      groupRoles: [],
      groupPermissions: [],
      defaultCompanyId: null,
      mfa: { enabled: false, required: false, setupRequired: false },
      companies: [],
    });
  });
});

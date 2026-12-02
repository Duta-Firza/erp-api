import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, sessions } from '../../../src/db/schema';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  randomIp,
  sessionTokenFrom,
  TEST_PASSWORD,
} from '../../support/api';
import { asSystem, createTestDb, type TestDb } from '../../support/db';

const CHROME_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1.1 Mobile/15E148 Safari/604.1';
const URL = '/api/v1/me/sessions';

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

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

interface MySession {
  id: string;
  device: { label: string | null; browser: string | null; os: string | null; kind: string };
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

/** Signs in from a device and returns the token and the session ID. */
async function signInFrom(
  email: string,
  userAgent: string,
  ip = randomIp(),
): Promise<{ token: string; sessionId: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress: ip,
    headers: { origin: APP_ORIGIN, 'user-agent': userAgent },
    payload: { email, password: TEST_PASSWORD },
  });
  const token = sessionTokenFrom(response);
  if (response.statusCode !== 200 || token === undefined) {
    throw new Error(`login failed with ${response.statusCode}`);
  }
  const list = await asSession(app, token, { method: 'GET', url: URL });
  const current = list.json<{ data: MySession[] }>().data.find((item) => item.current);
  if (current === undefined) {
    throw new Error('no current session');
  }
  return { token, sessionId: current.id };
}

const get = (token: string) => asSession(app, token, { method: 'GET', url: URL });
const revoke = (token: string, id: string) =>
  asSession(app, token, { method: 'POST', url: `${URL}/${id}/revoke` });
const meStatus = async (token: string) =>
  (await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode;

describe('GET /api/v1/me/sessions (IAM-04)', () => {
  it('lists active sessions with the device, current first, then by last activity', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const phone = await signInFrom(user.email, SAFARI_IPHONE, '198.51.100.7');
    const laptop = await signInFrom(user.email, CHROME_WINDOWS);
    const old = await signInFrom(user.email, 'curl/8.7.1');
    // The phone was used most recently; the old session longer ago.
    await testDb.db
      .update(sessions)
      .set({ lastSeenAt: new Date(Date.now() + 60_000) })
      .where(eq(sessions.id, phone.sessionId));
    await testDb.db
      .update(sessions)
      .set({ lastSeenAt: new Date(Date.now() - 3_600_000) })
      .where(eq(sessions.id, old.sessionId));

    const response = await get(laptop.token);
    expect(response.statusCode).toBe(200);
    const data = response.json<{ data: MySession[] }>().data;
    expect(data.map((item) => item.id)).toEqual([laptop.sessionId, phone.sessionId, old.sessionId]);
    expect(data[0]).toMatchObject({
      current: true,
      device: { label: 'Chrome · Windows', browser: 'Chrome', os: 'Windows', kind: 'desktop' },
    });
    expect(data[1]).toMatchObject({
      current: false,
      ip: '198.51.100.7',
      device: { label: 'Safari · iOS', browser: 'Safari', os: 'iOS', kind: 'mobile' },
    });
    expect(data[2]).toMatchObject({
      device: { label: null, browser: null, os: null, kind: 'unknown' },
    });
    expect(Object.keys(data[0] ?? {}).sort()).toEqual(
      ['createdAt', 'current', 'device', 'id', 'ip', 'lastSeenAt'].sort(),
    );
  });

  it('leaves out revoked and expired sessions, and other users’ sessions', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const other = await insertUserWithPassword(testDb.db);
    const current = await signInFrom(user.email, CHROME_WINDOWS);
    const expired = await signInFrom(user.email, SAFARI_IPHONE);
    const revoked = await signInFrom(user.email, SAFARI_IPHONE);
    await signInFrom(other.email, CHROME_WINDOWS);
    await testDb.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.id, expired.sessionId));
    await testDb.db
      .update(sessions)
      .set({ revokedAt: new Date(), revokedReason: 'logout' })
      .where(eq(sessions.id, revoked.sessionId));
    const data = (await get(current.token)).json<{ data: MySession[] }>().data;
    expect(data.map((item) => item.id)).toEqual([current.sessionId]);
  });

  it('needs a session', async () => {
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
  });
});

describe('POST /api/v1/me/sessions/{id}/revoke (IAM-04)', () => {
  it('signs out another own session, whose next request is 401, audited', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const laptop = await signInFrom(user.email, CHROME_WINDOWS);
    const phone = await signInFrom(user.email, SAFARI_IPHONE);
    expect(await meStatus(phone.token)).toBe(200);

    const response = await revoke(laptop.token, phone.sessionId);
    expect(response.statusCode, response.body).toBe(204);
    expect(await meStatus(phone.token)).toBe(401);
    expect(await meStatus(laptop.token)).toBe(200);
    const [row] = await testDb.db
      .select({ reason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.id, phone.sessionId));
    expect(row?.reason).toBe('revoked_by_user');
    const entries = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'session'), eq(auditLogs.entityId, phone.sessionId))),
      ),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        action: 'revoke',
        actorUserId: user.id,
        companyId: null,
        metadata: { reason: 'revoked_by_user' },
      }),
    ]);
  });

  it('refuses the current session with CURRENT_SESSION', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const laptop = await signInFrom(user.email, CHROME_WINDOWS);
    const response = await revoke(laptop.token, laptop.sessionId);
    expect(response.statusCode).toBe(422);
    expect(code(response)).toBe('CURRENT_SESSION');
    expect(await meStatus(laptop.token)).toBe(200);
  });

  it('answers 404 for another user’s, a revoked, an expired or an unknown session', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const other = await insertUserWithPassword(testDb.db);
    const mine = await signInFrom(user.email, CHROME_WINDOWS);
    const theirs = await signInFrom(other.email, CHROME_WINDOWS);
    const revoked = await signInFrom(user.email, SAFARI_IPHONE);
    const expired = await signInFrom(user.email, SAFARI_IPHONE);
    expect((await revoke(mine.token, revoked.sessionId)).statusCode).toBe(204);
    await testDb.db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.id, expired.sessionId));

    for (const id of [
      theirs.sessionId,
      revoked.sessionId,
      expired.sessionId,
      '0190a6f0-0000-7000-8000-000000000000',
    ]) {
      const response = await revoke(mine.token, id);
      expect(response.statusCode, id).toBe(404);
      expect(code(response)).toBe('NOT_FOUND');
    }
    expect(await meStatus(theirs.token)).toBe(200);
    expect((await revoke(mine.token, 'not-a-uuid')).statusCode).toBe(422);
  });
});

describe('POST /api/v1/me/sessions/revoke-others (IAM-04)', () => {
  it('signs out every other session and keeps the current one', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const laptop = await signInFrom(user.email, CHROME_WINDOWS);
    const phone = await signInFrom(user.email, SAFARI_IPHONE);
    const tablet = await signInFrom(user.email, SAFARI_IPHONE);

    const response = await asSession(app, laptop.token, {
      method: 'POST',
      url: `${URL}/revoke-others`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ revoked: 2 });
    expect(await meStatus(phone.token)).toBe(401);
    expect(await meStatus(tablet.token)).toBe(401);
    expect(await meStatus(laptop.token)).toBe(200);
    expect(
      (await get(laptop.token)).json<{ data: MySession[] }>().data.map((item) => item.id),
    ).toEqual([laptop.sessionId]);

    const again = await asSession(app, laptop.token, {
      method: 'POST',
      url: `${URL}/revoke-others`,
    });
    expect(again.json()).toEqual({ revoked: 0 });
  });
});

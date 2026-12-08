import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import type { AppEnv } from '../../../src/config/env';
import { auditLogs, sessions, users } from '../../../src/db/schema';
import { hashSessionToken } from '../../../src/iam/sessions/session-token';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  postLogin,
  randomIp,
  sessionTokenFrom,
  TEST_PASSWORD,
} from '../../support/api';
import { closedPort } from '../../support/closed-port';
import { asSystem, createTestDb, type TestDb } from '../../support/db';
import { challengeTokenFrom, enableMfa, securityEvents } from '../../support/mfa';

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

function verify(
  target: NestFastifyApplication,
  challenge: string | undefined,
  payload: unknown,
  remoteAddress: string = randomIp(),
): Promise<InjectResponse> {
  return target.inject({
    method: 'POST',
    url: '/api/v1/auth/mfa/verify',
    remoteAddress,
    headers: { origin: APP_ORIGIN },
    ...(challenge === undefined ? {} : { cookies: { erp_mfa: challenge } }),
    payload: payload as object,
  });
}

/** The password step for a user with 2FA: returns the challenge token. */
async function passwordStep(
  email: string,
  target: NestFastifyApplication = app,
  ip: string = randomIp(),
): Promise<string> {
  const response = await postLogin(target, email, TEST_PASSWORD, ip);
  expect(response.statusCode, response.body).toBe(200);
  const token = challengeTokenFrom(response);
  expect(token).toBeDefined();
  return token ?? '';
}

function userAudit(userId: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select({ action: auditLogs.action, metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'user'), eq(auditLogs.entityId, userId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

async function newMfaUser(options: { recoveryCodes?: number } = {}) {
  const user = await insertUserWithPassword(testDb.db);
  const mfa = await enableMfa(testDb.db, user.id, options);
  return { user, mfa };
}

describe('the password step with 2FA (OPS-05)', () => {
  it('answers mfa_required with a challenge cookie and creates no session yet', async () => {
    const { user } = await newMfaUser();
    const response = await postLogin(app, user.email, TEST_PASSWORD);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; methods: string[]; expiresAt: string }>();
    expect(body).toEqual({
      status: 'mfa_required',
      methods: ['totp', 'recovery_code'],
      expiresAt: expect.any(String),
    });
    const left = new Date(body.expiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(290_000);
    expect(left).toBeLessThanOrEqual(300_000);
    expect(sessionTokenFrom(response)).toBeUndefined();
    expect(String(response.headers['set-cookie'])).toMatch(
      /^erp_mfa=[A-Za-z0-9_-]{43}; Max-Age=300; Path=\/api\/v1\/auth\/mfa; HttpOnly; Secure; SameSite=Strict$/,
    );
    const [stored] = await testDb.db.select().from(users).where(eq(users.id, user.id));
    expect(stored?.lastLoginAt).toBeNull();
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
  });

  it('offers only TOTP when no recovery code is left', async () => {
    const { user } = await newMfaUser({ recoveryCodes: 0 });
    const response = await postLogin(app, user.email, TEST_PASSWORD);
    expect(response.json()).toMatchObject({ status: 'mfa_required', methods: ['totp'] });
  });
});

describe('POST /api/v1/auth/mfa/verify', () => {
  it('signs in with the current code, records the factor and ends the challenge', async () => {
    const { user, mfa } = await newMfaUser();
    const challenge = await passwordStep(user.email);

    const response = await verify(app, challenge, { code: mfa.code() });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      status: 'signed_in',
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        locale: 'id',
        avatarUrl: null,
      },
      recoveryCodesRemaining: null,
    });
    expect(String(response.headers['set-cookie'])).toContain(
      'erp_mfa=; Max-Age=0; Path=/api/v1/auth/mfa',
    );
    const token = sessionTokenFrom(response) ?? '';
    const [session] = await testDb.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSessionToken(token)));
    expect(session).toMatchObject({ userId: user.id, mfaMethod: 'totp' });
    expect(session?.mfaVerifiedAt).toBeInstanceOf(Date);
    expect((await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      200,
    );
    const audit = await userAudit(user.id);
    expect(audit.at(-1)).toEqual({
      action: 'login',
      metadata: { sessionId: session?.id, mfaMethod: 'totp' },
    });
    const [stored] = await testDb.db.select().from(users).where(eq(users.id, user.id));
    expect(stored?.lastLoginAt).toBeInstanceOf(Date);

    // The challenge is used up.
    const again = await verify(app, challenge, { code: mfa.code(1) });
    expect(again.statusCode).toBe(401);
    expect(codeOf(again)).toBe('MFA_CHALLENGE_INVALID');
  });

  it('refuses a code that was already accepted in its window (no replay)', async () => {
    const { user, mfa } = await newMfaUser();
    const code = mfa.code();
    expect((await verify(app, await passwordStep(user.email), { code })).statusCode).toBe(200);

    const replay = await verify(app, await passwordStep(user.email), { code });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'MFA_CODE_INVALID', attemptsLeft: 4 });
    // The next step's code still works.
    expect(
      (await verify(app, await passwordStep(user.email), { code: mfa.code(1) })).statusCode,
    ).toBe(200);
  });

  it('lets two parallel verifications with the same code succeed at most once', async () => {
    const { user, mfa } = await newMfaUser();
    const [first, second] = await Promise.all([passwordStep(user.email), passwordStep(user.email)]);
    const code = mfa.code();
    const responses = await Promise.all([
      verify(app, first, { code }),
      verify(app, second, { code }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 401]);
  });

  it('answers a wrong code with the attempts left and audits it', async () => {
    const { user, mfa } = await newMfaUser();
    const challenge = await passwordStep(user.email);
    const wrong = mfa.code() === '000000' ? '111111' : '000000';

    const response = await verify(app, challenge, { code: wrong });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'MFA_CODE_INVALID', attemptsLeft: 4 });
    expect((await userAudit(user.id)).map((entry) => entry.action)).toEqual(['mfa_failed']);
    // The challenge still works with the right code.
    expect((await verify(app, challenge, { code: mfa.code() })).statusCode).toBe(200);
  });

  it('locks the second factor after 5 wrong codes for one user and notifies them', async () => {
    const { user, mfa } = await newMfaUser();
    const wrong = mfa.code() === '000000' ? '111111' : '000000';
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await verify(app, await passwordStep(user.email), { code: wrong });
      expect(codeOf(response)).toBe('MFA_CODE_INVALID');
    }
    const challenge = await passwordStep(user.email);
    const locked = await verify(app, challenge, { code: wrong });
    expect(locked.statusCode).toBe(429);
    expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(locked.headers['retry-after'])).toBe(15 * 60);

    // Even the right code waits for the lock, on a new challenge too.
    const next = await verify(app, await passwordStep(user.email), { code: mfa.code() });
    expect(next.statusCode).toBe(429);
    expect(Number(next.headers['retry-after'])).toBeGreaterThan(0);

    const actions = (await userAudit(user.id)).map((entry) => entry.action);
    expect(actions.filter((action) => action === 'mfa_failed')).toHaveLength(5);
    expect(actions).toContain('mfa_locked');
    expect(await securityEvents(testDb, user.id)).toEqual([{ event: 'mfa_locked' }]);
  });

  it('ends a challenge after 5 wrong codes on it', async () => {
    // A higher per-user limit, so the per-challenge limit shows on its own.
    const lenient = await createApiTestApp({ env: { LOGIN_MAX_FAILURES_PER_EMAIL: 10 } });
    try {
      const { user, mfa } = await newMfaUser();
      const wrong = mfa.code() === '000000' ? '111111' : '000000';
      const challenge = await passwordStep(user.email, lenient);
      const answers: string[] = [];
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        answers.push(codeOf(await verify(lenient, challenge, { code: wrong })));
      }
      expect(answers).toEqual([
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CODE_INVALID',
        'MFA_CHALLENGE_INVALID',
      ]);
      expect(codeOf(await verify(lenient, challenge, { code: mfa.code() }))).toBe(
        'MFA_CHALLENGE_INVALID',
      );
    } finally {
      await lenient.close();
    }
  });

  it('counts wrong codes toward the login limit per IP', async () => {
    const strict = await createApiTestApp({ env: { LOGIN_MAX_FAILURES_PER_IP: 3 } });
    try {
      const { user, mfa } = await newMfaUser();
      const ip = randomIp();
      const wrong = mfa.code() === '000000' ? '111111' : '000000';
      const challenge = await passwordStep(user.email, strict, ip);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        expect(codeOf(await verify(strict, challenge, { code: wrong }, ip))).toBe(
          'MFA_CODE_INVALID',
        );
      }
      const blocked = await postLogin(strict, user.email, TEST_PASSWORD, ip);
      expect(blocked.statusCode).toBe(429);
      expect(codeOf(blocked)).toBe('TOO_MANY_ATTEMPTS');
    } finally {
      await strict.close();
    }
  });

  it('signs in once with each recovery code and notifies the user with the codes left', async () => {
    const { user, mfa } = await newMfaUser();
    const [code] = mfa.recoveryCodes;
    const response = await verify(app, await passwordStep(user.email), {
      recoveryCode: ` ${code?.toLowerCase().replace('-', ' ')} `,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: 'signed_in', recoveryCodesRemaining: 9 });
    const token = sessionTokenFrom(response) ?? '';
    const [session] = await testDb.db
      .select({ mfaMethod: sessions.mfaMethod })
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSessionToken(token)));
    expect(session?.mfaMethod).toBe('recovery_code');
    expect((await userAudit(user.id)).at(-1)?.metadata).toMatchObject({
      mfaMethod: 'recovery_code',
      recoveryCodeUsed: true,
    });
    expect(await securityEvents(testDb, user.id)).toEqual([
      { event: 'recovery_code_used', remaining: 9 },
    ]);

    const again = await verify(app, await passwordStep(user.email), { recoveryCode: code });
    expect(again.statusCode).toBe(401);
    expect(codeOf(again)).toBe('MFA_CODE_INVALID');
  });

  it('refuses a missing challenge, both factors at once, and a disabled account', async () => {
    const { user, mfa } = await newMfaUser();
    const missing = await verify(app, undefined, { code: mfa.code() });
    expect(missing.statusCode).toBe(401);
    expect(codeOf(missing)).toBe('MFA_CHALLENGE_INVALID');
    expect(codeOf(await verify(app, 'x'.repeat(43), { code: mfa.code() }))).toBe(
      'MFA_CHALLENGE_INVALID',
    );

    const challenge = await passwordStep(user.email);
    const both = await verify(app, challenge, {
      code: mfa.code(),
      recoveryCode: mfa.recoveryCodes[0],
    });
    expect(both.statusCode).toBe(422);
    expect(codeOf(both)).toBe('VALIDATION_FAILED');

    await testDb.db.update(users).set({ status: 'disabled' }).where(eq(users.id, user.id));
    const disabled = await verify(app, challenge, { code: mfa.code() });
    expect(disabled.statusCode).toBe(403);
    expect(codeOf(disabled)).toBe('ACCOUNT_DISABLED');
  });

  it('requires the app Origin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { origin: 'https://evil.example' },
      payload: { code: '123456' },
    });
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('fails closed with 503 when Redis is down', async () => {
    const env: Partial<AppEnv> = { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` };
    const down = await createApiTestApp({ env });
    try {
      const response = await verify(down, 'x'.repeat(43), { code: '123456' });
      expect(response.statusCode).toBe(503);
      expect(codeOf(response)).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await down.close();
    }
  });
});

import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, sessions, users, userTokens } from '../../../src/db/schema';
import { UserTokensService } from '../../../src/iam/accounts/user-tokens.service';
import { IAM_QUEUE } from '../../../src/iam/jobs/iam.queue';
import { hashSessionToken } from '../../../src/iam/sessions/session-token';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  exhaustedIp,
  type InjectResponse,
  insertUserWithPassword,
  postLogin,
  randomIp,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { closedPort } from '../../support/closed-port';
import { asSystem, createTestDb, insertUser, type TestDb, uniqueEmail } from '../../support/db';
import { type Mailpit, startMailpit } from '../../support/mailpit';
import { waitFor } from '../../support/wait';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';

/** Own Redis databases: the reset flow (with a worker) and the rate limits (without one). */
const FLOW_DB = 6;
const LIMITS_DB = 7;
const NEW_PASSWORD = 'Kopi-tubruk-di-Makassar';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

function codeOf(response: InjectResponse): string {
  return problemSchema.parse(response.json()).code;
}

function requestReset(app: NestFastifyApplication, email: string, ip: string = randomIp()) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/password-reset/request',
    remoteAddress: ip,
    headers: { origin: APP_ORIGIN },
    payload: { email },
  });
}

function confirmReset(app: NestFastifyApplication, token: string, newPassword: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/password-reset/confirm',
    headers: { origin: APP_ORIGIN },
    payload: { token, newPassword },
  });
}

async function userAudit(userId: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select({
          action: auditLogs.action,
          actorUserId: auditLogs.actorUserId,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'user'), eq(auditLogs.entityId, userId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

async function tokensOf(userId: string) {
  return testDb.db
    .select()
    .from(userTokens)
    .where(eq(userTokens.userId, userId))
    .orderBy(userTokens.createdAt);
}

/** The token in a reset email's link. */
function tokenFromLink(text: string): string {
  const match = /\/reset-password#token=([A-Za-z0-9_-]{43})/.exec(text);
  if (match?.[1] === undefined) {
    throw new Error('no reset link in the email');
  }
  return match[1];
}

describe('password reset through email (IAM-02)', () => {
  let app: NestFastifyApplication;
  let worker: INestApplicationContext;
  let mailpit: Mailpit;

  beforeAll(async () => {
    mailpit = await startMailpit();
    app = await createApiTestApp({ env: { REDIS_URL: redisUrlWithDb(FLOW_DB) } });
    worker = await startTestWorker(FLOW_DB, {
      SMTP_HOST: mailpit.host,
      SMTP_PORT: mailpit.smtpPort,
    });
  });

  afterAll(async () => {
    await app?.close();
    await worker?.close();
    await mailpit?.stop();
  });

  it('emails a 30-minute link, then sets the password and signs out everywhere', async () => {
    const user = await insertUserWithPassword(testDb.db, { fullName: 'Ayu Lestari', locale: 'en' });
    const firstSession = await signIn(app, user.email);
    const secondSession = await signIn(app, user.email);

    const accepted = await requestReset(app, user.email.toUpperCase());
    expect(accepted.statusCode).toBe(202);
    expect(accepted.body).toBe('');

    const message = await mailpit.waitForMessage(user.email);
    expect(message.Subject).toBe('Reset your password');
    expect(message.Text).toContain(`${APP_ORIGIN}/reset-password#token=`);
    const token = tokenFromLink(message.Text);

    const [row] = await tokensOf(user.id);
    expect(row).toMatchObject({ purpose: 'password_reset', usedAt: null, revokedAt: null });
    expect(row?.tokenHash.equals(hashSessionToken(token))).toBe(true);
    const lifetime = (row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0);
    expect(lifetime).toBe(30 * 60_000);

    // The policy applies, including "not the email address"; the token survives a refusal.
    const weak = await confirmReset(app, token, user.email);
    expect(weak.statusCode).toBe(422);
    expect(weak.json()).toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATED',
      errors: [{ path: 'newPassword', code: 'same_as_email' }],
    });

    const confirmed = await confirmReset(app, token, NEW_PASSWORD);
    expect(confirmed.statusCode).toBe(204);
    for (const session of [firstSession, secondSession]) {
      const me = await asSession(app, session, { method: 'GET', url: '/api/v1/me' });
      expect(me.statusCode).toBe(401);
    }
    const revoked = await testDb.db
      .select({ reason: sessions.revokedReason })
      .from(sessions)
      .where(eq(sessions.userId, user.id));
    expect(revoked.map((item) => item.reason)).toEqual(['password_reset', 'password_reset']);

    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(401);
    expect((await postLogin(app, user.email, NEW_PASSWORD)).statusCode).toBe(200);

    // Single use.
    const reused = await confirmReset(app, token, 'Another-long-passphrase');
    expect(reused.statusCode).toBe(422);
    expect(codeOf(reused)).toBe('TOKEN_INVALID');

    const audit = await userAudit(user.id);
    expect(audit.map((entry) => entry.action)).toEqual([
      'login',
      'login',
      'password_reset_requested',
      'password_reset',
      'login_failed',
      'login',
    ]);
    expect(audit[2]).toMatchObject({ actorUserId: user.id, metadata: { emailSent: true } });
    expect(audit[3]).toMatchObject({
      actorUserId: user.id,
      metadata: { revokedSessions: 2, via: 'reset_token', activated: false },
    });
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('revokes the earlier link when a new one is requested', async () => {
    const user = await insertUserWithPassword(testDb.db);
    await requestReset(app, user.email);
    const first = tokenFromLink((await mailpit.waitForMessage(user.email)).Text);
    await requestReset(app, user.email);
    const second = await waitFor(
      async () => {
        const messages = await mailpit.messagesTo(user.email);
        return messages.length === 2 ? tokenFromLink(messages[0]?.Text ?? '') : undefined;
      },
      { what: 'the second reset email' },
    );
    expect(second).not.toBe(first);
    expect(codeOf(await confirmReset(app, first, NEW_PASSWORD))).toBe('TOKEN_INVALID');
    expect((await confirmReset(app, second, NEW_PASSWORD)).statusCode).toBe(204);
  });

  it('activates an account that never had a password', async () => {
    const user = await insertUser(testDb.db, { fullName: 'Belum Aktif' });
    expect((await requestReset(app, user.email)).statusCode).toBe(202);
    const message = await mailpit.waitForMessage(user.email);
    expect(message.Subject).toBe('Atur ulang kata sandi Anda');
    expect((await confirmReset(app, tokenFromLink(message.Text), NEW_PASSWORD)).statusCode).toBe(
      204,
    );
    expect((await postLogin(app, user.email, NEW_PASSWORD)).statusCode).toBe(200);
    const audit = await userAudit(user.id);
    expect(audit.find((entry) => entry.action === 'password_reset')?.metadata).toMatchObject({
      activated: true,
    });
  });

  it('sends nothing to a disabled account, and audits the request', async () => {
    const user = await insertUserWithPassword(testDb.db, { status: 'disabled' });
    expect((await requestReset(app, user.email)).statusCode).toBe(202);
    const audit = await waitFor(
      async () => {
        const entries = await userAudit(user.id);
        return entries.length > 0 ? entries : undefined;
      },
      { what: 'the audit entry' },
    );
    expect(audit).toEqual([
      expect.objectContaining({
        action: 'password_reset_requested',
        metadata: { emailSent: false, reason: 'user_disabled' },
      }),
    ]);
    expect(await mailpit.messagesTo(user.email)).toEqual([]);
    expect(await tokensOf(user.id)).toEqual([]);
  });

  it('answers 202 for an unknown email in about the same time', async () => {
    const known = await insertUserWithPassword(testDb.db);
    const time = async (email: string) => {
      const started = performance.now();
      const response = await requestReset(app, email);
      expect(response.statusCode).toBe(202);
      expect(response.body).toBe('');
      return performance.now() - started;
    };
    // Warm up, then compare the medians of a few requests each (both paths never read users).
    await time(uniqueEmail('warmup'));
    const knownTimes: number[] = [];
    const unknownTimes: number[] = [];
    for (let index = 0; index < 3; index++) {
      knownTimes.push(await time(known.email));
      unknownTimes.push(await time(uniqueEmail('nobody')));
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[1] ?? 0;
    expect(Math.abs(median(knownTimes) - median(unknownTimes))).toBeLessThan(100);
  });

  it('refuses an expired, unknown or malformed token', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const tokens = worker.get(UserTokensService);
    const { token } = await testDb.dbContext.transaction(() =>
      tokens.issue(user.id, 'password_reset', {
        ttlMs: 60_000,
        ip: null,
        now: new Date(Date.now() - 2 * 60_000),
      }),
    );
    for (const candidate of [token, 'A'.repeat(43), 'short']) {
      const response = await confirmReset(app, candidate, NEW_PASSWORD);
      expect(response.statusCode).toBe(422);
      expect(codeOf(response)).toBe('TOKEN_INVALID');
    }
  });

  it('refuses an activation token as a reset token, and revokes it when a password is set', async () => {
    const user = await insertUser(testDb.db);
    const tokens = worker.get(UserTokensService);
    const activation = await testDb.dbContext.transaction(() =>
      tokens.issue(user.id, 'activation', { ttlMs: 60_000, ip: null }),
    );
    expect(codeOf(await confirmReset(app, activation.token, NEW_PASSWORD))).toBe('TOKEN_INVALID');

    const reset = await testDb.dbContext.transaction(() =>
      tokens.issue(user.id, 'password_reset', { ttlMs: 60_000, ip: null }),
    );
    expect((await confirmReset(app, reset.token, NEW_PASSWORD)).statusCode).toBe(204);
    const rows = await tokensOf(user.id);
    expect(rows.find((row) => row.purpose === 'activation')?.revokedAt).not.toBeNull();
    expect(rows.find((row) => row.purpose === 'password_reset')?.usedAt).not.toBeNull();
  });
});

describe('password reset rate limits (IAM-02)', () => {
  let app: NestFastifyApplication;
  let queue: Queue;

  beforeAll(async () => {
    // No worker on this Redis database: queued requests stay countable.
    app = await createApiTestApp({ env: { REDIS_URL: redisUrlWithDb(LIMITS_DB) } });
    queue = app.get<Queue>(getQueueToken(IAM_QUEUE));
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await app?.close();
  });

  const queued = async () => (await queue.getJobs(['waiting'])).map((job) => job.data.email);

  it('queues at most 3 requests per email per hour, and still answers 202', async () => {
    const email = uniqueEmail('limited');
    for (let attempt = 0; attempt < 4; attempt++) {
      expect((await requestReset(app, email)).statusCode).toBe(202);
    }
    expect((await queued()).filter((item) => item === email)).toHaveLength(3);
  });

  it('queues at most 20 requests per IP per hour', async () => {
    const ip = exhaustedIp();
    const emails = Array.from({ length: 21 }, () => uniqueEmail('ip'));
    for (const email of emails) {
      expect((await requestReset(app, email, ip)).statusCode).toBe(202);
    }
    const all = await queued();
    expect(emails.filter((email) => all.includes(email))).toHaveLength(20);
    expect(all).not.toContain(emails[20]);
  });

  it('keeps only the request data the worker needs', async () => {
    const email = uniqueEmail('payload');
    await requestReset(app, email, '192.0.2.9');
    const job = (await queue.getJobs(['waiting'])).find((item) => item.data.email === email);
    expect(job?.data).toEqual({
      email,
      ip: '192.0.2.9',
      requestId: expect.any(String),
      userAgent: 'lightMyRequest',
    });
    expect(job?.opts).toMatchObject({ attempts: 3, removeOnComplete: true });
  });

  it('fails closed with 503 when Redis is down', async () => {
    const down = await createApiTestApp({
      env: { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` },
    });
    try {
      const response = await requestReset(down, uniqueEmail('down'));
      expect(response.statusCode).toBe(503);
      expect(codeOf(response)).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await down.close();
    }
  });
});

describe('POST /api/v1/me/password (IAM-02)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createApiTestApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  const change = (token: string, payload: object) =>
    asSession(app, token, { method: 'POST', url: '/api/v1/me/password', payload });

  it('changes the password and signs out every other session only', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const current = await signIn(app, user.email);
    const other = await signIn(app, user.email);
    const tokens = app.get(UserTokensService);
    await testDb.dbContext.transaction(() =>
      tokens.issue(user.id, 'password_reset', { ttlMs: 60_000, ip: null }),
    );

    const wrong = await change(current, {
      currentPassword: 'not-my-password',
      newPassword: NEW_PASSWORD,
    });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json()).toMatchObject({
      code: 'CURRENT_PASSWORD_INVALID',
      errors: [{ path: 'currentPassword' }],
    });

    const weak = await change(current, {
      currentPassword: TEST_PASSWORD,
      newPassword: 'password123',
    });
    expect(weak.statusCode).toBe(422);
    expect(weak.json()).toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATED',
      errors: [{ path: 'newPassword', code: 'too_common' }],
    });

    const changed = await change(current, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.statusCode).toBe(204);
    expect((await asSession(app, current, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      200,
    );
    expect((await asSession(app, other, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
      401,
    );
    expect((await postLogin(app, user.email, NEW_PASSWORD)).statusCode).toBe(200);

    const [stored] = await testDb.db
      .select({ changedAt: users.passwordChangedAt })
      .from(users)
      .where(eq(users.id, user.id));
    expect(stored?.changedAt).toBeInstanceOf(Date);
    expect((await tokensOf(user.id))[0]?.revokedAt).not.toBeNull();
    const audit = await userAudit(user.id);
    expect(audit.find((entry) => entry.action === 'password_change')).toMatchObject({
      actorUserId: user.id,
      metadata: { revokedSessions: 1 },
    });
  });

  it('locks password changes after 5 wrong current passwords (429, audited once)', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const session = await signIn(app, user.email);
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await change(session, {
        currentPassword: `wrong-password-${attempt}`,
        newPassword: NEW_PASSWORD,
      });
      expect(codeOf(wrong)).toBe('CURRENT_PASSWORD_INVALID');
    }
    // Locked: even the right current password is refused, and nothing changes.
    const locked = await change(session, {
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(locked.statusCode).toBe(429);
    expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(200);
    const audit = await userAudit(user.id);
    expect(audit.filter((entry) => entry.action === 'password_change_locked')).toEqual([
      expect.objectContaining({ actorUserId: user.id, metadata: { lockoutMinutes: 15 } }),
    ]);
    expect(audit.some((entry) => entry.action === 'password_change')).toBe(false);
  });

  it('resets the count after a successful change', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const session = await signIn(app, user.email);
    const wrongTimes = async (times: number) => {
      for (let attempt = 0; attempt < times; attempt++) {
        const response = await change(session, {
          currentPassword: 'not-my-password',
          newPassword: 'Another-long-passphrase',
        });
        expect(codeOf(response)).toBe('CURRENT_PASSWORD_INVALID');
      }
    };
    await wrongTimes(4);
    expect(
      (await change(session, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD }))
        .statusCode,
    ).toBe(204);
    await wrongTimes(4);
    expect(
      (
        await change(session, {
          currentPassword: NEW_PASSWORD,
          newPassword: 'Third-long-passphrase',
        })
      ).statusCode,
    ).toBe(204);
  });

  it('fails closed with 503 when Redis is down', async () => {
    const user = await insertUserWithPassword(testDb.db);
    const session = await signIn(app, user.email);
    const down = await createApiTestApp({
      env: { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` },
    });
    try {
      const response = await asSession(down, session, {
        method: 'POST',
        url: '/api/v1/me/password',
        payload: { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(response.statusCode).toBe(503);
      expect(codeOf(response)).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await down.close();
    }
    expect((await postLogin(app, user.email, TEST_PASSWORD)).statusCode).toBe(200);
  });

  it('needs a session and the app origin', async () => {
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/me/password',
      headers: { origin: APP_ORIGIN },
      payload: { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(anonymous.statusCode).toBe(401);
    const user = await insertUserWithPassword(testDb.db);
    const session = await signIn(app, user.email);
    const foreign = await asSession(app, session, {
      method: 'POST',
      url: '/api/v1/me/password',
      headers: { origin: 'https://evil.example.com' },
      payload: { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(foreign.statusCode).toBe(403);
    expect(codeOf(foreign)).toBe('ORIGIN_NOT_ALLOWED');
  });
});

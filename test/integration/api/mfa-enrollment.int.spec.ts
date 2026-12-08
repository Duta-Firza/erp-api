import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, sessions, userMfa, userRecoveryCodes } from '../../../src/db/schema';
import { base32Decode } from '../../../src/iam/mfa/base32';
import { hotp, timeStep } from '../../../src/iam/mfa/totp';
import { hashSessionToken } from '../../../src/iam/sessions/session-token';
import { UsersService } from '../../../src/iam/users/users.service';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  postLogin,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  insertCompany,
  syncCatalog,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import {
  challengeTokenFrom,
  enableMfa,
  securityEvents,
  signInWithMfa,
  TEST_SECRET_BOX,
} from '../../support/mfa';
import { MFA_SETUP_ALLOWLIST } from '../../support/route-lists';

const ME = '/api/v1/me/mfa';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let companyId: string;

beforeAll(async () => {
  // Own database: the group user list counts every admin. Enforcement on, as in production.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({
    databaseUrl: database.appUrl,
    env: { MFA_ENFORCE_FOR_ADMINS: true },
  });
  testDb = createTestDb(database.appUrl);
  await syncCatalog(testDb);
  companyId = (await insertCompany(testDb.db)).id;
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

const codeOf = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function call(
  token: string,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
): Promise<InjectResponse> {
  return asSession(app, token, { method, url, ...(payload === undefined ? {} : { payload }) });
}

/** A user without any role, signed in now. */
async function plainUser() {
  const user = await insertUserWithPassword(testDb.db);
  return { user, token: await signIn(app, user.email) };
}

/** Makes the session older than the 10 minutes of the recent sign-in rule. */
async function age(token: string, minutes = 11): Promise<void> {
  await testDb.db
    .update(sessions)
    .set({ createdAt: new Date(Date.now() - minutes * 60_000) })
    .where(eq(sessions.tokenHash, hashSessionToken(token)));
}

/** Starts and confirms a setup; returns the secret and the recovery codes. */
async function setUp(token: string) {
  const started = await call(token, 'POST', `${ME}/totp/setup`, {});
  expect(started.statusCode, started.body).toBe(200);
  const secret = base32Decode(started.json<{ secret: string }>().secret);
  const confirmed = await call(token, 'POST', `${ME}/totp/confirm`, {
    code: hotp(secret, timeStep(new Date())),
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  return { secret, recoveryCodes: confirmed.json<{ recoveryCodes: string[] }>().recoveryCodes };
}

function audit(userId: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select({
          entityType: auditLogs.entityType,
          action: auditLogs.action,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(eq(auditLogs.entityId, userId))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('GET /api/v1/me/mfa', () => {
  it('reports 2FA off, not required, and no password needed right after sign-in', async () => {
    const { token } = await plainUser();
    const response = await call(token, 'GET', ME);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      enabled: false,
      required: false,
      setupRequired: false,
      enforced: true,
      enabledAt: null,
      recoveryCodesRemaining: null,
      reauthRequired: false,
    });
    await age(token);
    expect((await call(token, 'GET', ME)).json()).toMatchObject({ reauthRequired: true });
  });
});

describe('setting up 2FA (OPS-05)', () => {
  it('shows the key, the URI and the QR code, then turns 2FA on with ten recovery codes', async () => {
    const { user, token } = await plainUser();
    const other = await signIn(app, user.email);
    const started = await call(token, 'POST', `${ME}/totp/setup`, {});
    expect(started.statusCode, started.body).toBe(200);
    const setup = started.json<{
      secret: string;
      otpauthUri: string;
      qrCodeSvg: string;
      expiresAt: string;
    }>();
    expect(setup.secret).toMatch(/^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    expect(setup.otpauthUri).toBe(
      `otpauth://totp/BILO:${encodeURIComponent(user.email)}?secret=${setup.secret.replaceAll(' ', '')}&issuer=BILO&algorithm=SHA1&digits=6&period=30`,
    );
    expect(setup.qrCodeSvg.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const ttl = new Date(setup.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(14 * 60_000);
    // Stored sealed only.
    const [pending] = await testDb.db.select().from(userMfa).where(eq(userMfa.userId, user.id));
    expect(pending).toMatchObject({ status: 'pending', confirmAttempts: 0 });
    expect(pending?.secretEncrypted.includes(base32Decode(setup.secret))).toBe(false);

    const secret = base32Decode(setup.secret);
    const confirmed = await call(token, 'POST', `${ME}/totp/confirm`, {
      code: hotp(secret, timeStep(new Date())),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    const codes = confirmed.json<{ recoveryCodes: string[] }>().recoveryCodes;
    expect(codes).toHaveLength(10);
    expect(codes.every((code) => /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/.test(code))).toBe(
      true,
    );

    // This session counts as verified; the other one is signed out.
    const [current] = await testDb.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSessionToken(token)));
    expect(current).toMatchObject({ mfaMethod: 'setup', revokedAt: null });
    expect((await call(other, 'GET', '/api/v1/me')).statusCode).toBe(401);
    const [revoked] = await testDb.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashSessionToken(other)));
    expect(revoked?.revokedReason).toBe('mfa_enabled');

    expect((await call(token, 'GET', ME)).json()).toMatchObject({
      enabled: true,
      enabledAt: expect.any(String),
      recoveryCodesRemaining: 10,
    });
    const entries = await audit(user.id);
    expect(entries.at(-1)).toEqual({
      entityType: 'user',
      action: 'mfa_enable',
      metadata: { revokedSessions: 1 },
    });
    expect(JSON.stringify(entries)).not.toContain(codes[0]);
    expect(await securityEvents(testDb, user.id)).toEqual([{ event: 'mfa_enabled' }]);

    // The next sign-in asks for a code.
    const login = await postLogin(app, user.email, TEST_PASSWORD);
    expect(login.json()).toMatchObject({ status: 'mfa_required' });
    expect(codeOf(await call(token, 'POST', `${ME}/totp/setup`, {}))).toBe('MFA_ALREADY_ENABLED');
    expect(codeOf(await call(token, 'POST', `${ME}/totp/confirm`, { code: '123456' }))).toBe(
      'MFA_ALREADY_ENABLED',
    );
  });

  it('answers wrong codes with the attempts left and ends the setup at the fifth', async () => {
    const { token } = await plainUser();
    expect(codeOf(await call(token, 'POST', `${ME}/totp/confirm`, { code: '123456' }))).toBe(
      'MFA_SETUP_NOT_STARTED',
    );
    const started = await call(token, 'POST', `${ME}/totp/setup`, {});
    const secret = base32Decode(started.json<{ secret: string }>().secret);
    const right = hotp(secret, timeStep(new Date()));
    const wrong = right === '000000' ? '111111' : '000000';
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await call(token, 'POST', `${ME}/totp/confirm`, { code: wrong });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        code: 'MFA_CODE_INVALID',
        attemptsLeft: 5 - attempt,
      });
    }
    const fifth = await call(token, 'POST', `${ME}/totp/confirm`, { code: wrong });
    expect(fifth.statusCode).toBe(409);
    expect(codeOf(fifth)).toBe('MFA_SETUP_NOT_STARTED');
    expect(codeOf(await call(token, 'POST', `${ME}/totp/confirm`, { code: right }))).toBe(
      'MFA_SETUP_NOT_STARTED',
    );
  });

  it('ends a setup after 15 minutes', async () => {
    const { user, token } = await plainUser();
    const started = await call(token, 'POST', `${ME}/totp/setup`, {});
    const secret = base32Decode(started.json<{ secret: string }>().secret);
    await testDb.db
      .update(userMfa)
      .set({ pendingExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(userMfa.userId, user.id));
    const response = await call(token, 'POST', `${ME}/totp/confirm`, {
      code: hotp(secret, timeStep(new Date())),
    });
    expect(codeOf(response)).toBe('MFA_SETUP_NOT_STARTED');
  });

  it('asks for the password when the sign-in is older than 10 minutes', async () => {
    const { token } = await plainUser();
    await age(token);
    const missing = await call(token, 'POST', `${ME}/totp/setup`, {});
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toMatchObject({
      code: 'CURRENT_PASSWORD_REQUIRED',
      errors: [{ path: 'currentPassword' }],
    });
    const wrong = await call(token, 'POST', `${ME}/totp/setup`, {
      currentPassword: 'wrong-pass-1',
    });
    expect(codeOf(wrong)).toBe('CURRENT_PASSWORD_INVALID');
    const right = await call(token, 'POST', `${ME}/totp/setup`, { currentPassword: TEST_PASSWORD });
    expect(right.statusCode).toBe(200);
  });

  it('locks the actions after 5 wrong passwords, sharing the password change counter', async () => {
    const { token } = await plainUser();
    await age(token);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(
        codeOf(await call(token, 'POST', `${ME}/totp/setup`, { currentPassword: 'wrong-pass-1' })),
      ).toBe('CURRENT_PASSWORD_INVALID');
    }
    const locked = await call(token, 'POST', `${ME}/totp/setup`, {
      currentPassword: TEST_PASSWORD,
    });
    expect(locked.statusCode).toBe(429);
    expect(codeOf(locked)).toBe('TOO_MANY_ATTEMPTS');
    const change = await call(token, 'POST', '/api/v1/me/password', {
      currentPassword: TEST_PASSWORD,
      newPassword: 'another-good-password-9',
    });
    expect(change.statusCode).toBe(429);
  });

  it('allows at most 10 setups per hour', async () => {
    const { token } = await plainUser();
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await call(token, 'POST', `${ME}/totp/setup`, {})).statusCode).toBe(200);
    }
    const limited = await call(token, 'POST', `${ME}/totp/setup`, {});
    expect(limited.statusCode).toBe(429);
    expect(codeOf(limited)).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('recovery codes and turning 2FA off', () => {
  it('replaces the recovery codes, so the old ones stop working', async () => {
    const { user, token } = await plainUser();
    const { recoveryCodes: old } = await setUp(token);
    const response = await call(token, 'POST', `${ME}/recovery-codes`, {});
    expect(response.statusCode, response.body).toBe(200);
    const fresh = response.json<{ recoveryCodes: string[] }>().recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toContain(old[0]);
    expect(
      await testDb.db.select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id)),
    ).toHaveLength(10);

    const challenge = challengeTokenFrom(await postLogin(app, user.email, TEST_PASSWORD));
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { origin: APP_ORIGIN },
      cookies: { erp_mfa: challenge ?? '' },
      payload: { recoveryCode: old[0] },
    });
    expect(codeOf(refused)).toBe('MFA_CODE_INVALID');
    expect((await audit(user.id)).map((entry) => entry.action)).toContain(
      'mfa_recovery_codes_regenerate',
    );
    expect(await securityEvents(testDb, user.id)).toEqual([
      { event: 'mfa_enabled' },
      { event: 'recovery_codes_regenerated' },
    ]);
  });

  it('turns 2FA off for a user whose role does not require it, keeping the sessions', async () => {
    const { user, token } = await plainUser();
    await setUp(token);
    const response = await call(token, 'POST', `${ME}/disable`, {});
    expect(response.statusCode, response.body).toBe(204);
    expect(await testDb.db.select().from(userMfa).where(eq(userMfa.userId, user.id))).toEqual([]);
    expect(
      await testDb.db.select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, user.id)),
    ).toEqual([]);
    expect((await call(token, 'GET', ME)).json()).toMatchObject({ enabled: false });
    expect((await audit(user.id)).at(-1)?.action).toBe('mfa_disable');
    expect((await securityEvents(testDb, user.id)).at(-1)).toEqual({ event: 'mfa_disabled' });
    expect(codeOf(await call(token, 'POST', `${ME}/disable`, {}))).toBe('MFA_NOT_ENABLED');
    expect(codeOf(await call(token, 'POST', `${ME}/recovery-codes`, {}))).toBe('MFA_NOT_ENABLED');
    // The next sign-in needs no code.
    expect((await postLogin(app, user.email, TEST_PASSWORD)).json()).toMatchObject({
      status: 'signed_in',
    });
  });

  it('refuses to turn 2FA off while a role requires it', async () => {
    const user = await insertUserWithPassword(testDb.db);
    await grantCompanyRole(testDb, companyId, user.id, 'hr_admin');
    await enableMfa(testDb.db, user.id);
    const token = await signInWithMfa(app, user.email, TEST_PASSWORD, await secretOf(user.id));
    const response = await call(token, 'POST', `${ME}/disable`, {});
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('MFA_REQUIRED_FOR_ROLE');
  });
});

/** The secret `enableMfa` stored for a user, opened with the test key. */
async function secretOf(userId: string): Promise<Buffer> {
  const [row] = await testDb.db.select().from(userMfa).where(eq(userMfa.userId, userId));
  if (row === undefined) {
    throw new Error('no 2FA');
  }
  return TEST_SECRET_BOX.open(row.secretEncrypted, row.keyId, userId);
}

describe('enforcement for admin roles', () => {
  it('restricts an admin without 2FA to the setup, then lets them in once it is on', async () => {
    const admin = await insertUserWithPassword(testDb.db);
    await grantGroupRole(testDb.db, admin.id);
    const token = await signIn(app, admin.email);

    const me = await call(token, 'GET', '/api/v1/me');
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      mfa: { enabled: false, required: true, setupRequired: true },
    });
    expect((await call(token, 'GET', ME)).json()).toMatchObject({
      required: true,
      setupRequired: true,
    });
    const refused = await call(token, 'GET', '/api/v1/group/users');
    expect(refused.statusCode).toBe(403);
    expect(codeOf(refused)).toBe('MFA_SETUP_REQUIRED');

    await setUp(token);
    expect((await call(token, 'GET', '/api/v1/group/users')).statusCode).toBe(200);
    expect((await call(token, 'GET', '/api/v1/me')).json()).toMatchObject({
      mfa: { enabled: true, required: true, setupRequired: false },
    });
  });

  it('refuses every route outside the setup allowlist for a restricted session', async () => {
    const hr = await insertUserWithPassword(testDb.db);
    await grantCompanyRole(testDb, companyId, hr.id, 'hr_admin');
    const token = await signIn(app, hr.email);
    const document = (await app.inject({ method: 'GET', url: '/api/docs/openapi.json' })).json<{
      paths: Record<string, Record<string, { operationId: string; security?: unknown }>>;
    }>();
    const publicOperations = new Set([
      'getHealth',
      'getHealthReady',
      'getBranding',
      'getClientConfig',
      'login',
      'verifyMfa',
      'requestPasswordReset',
      'confirmPasswordReset',
      'checkActivation',
      'activateAccount',
    ]);
    const checked: string[] = [];
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        if (
          publicOperations.has(operation.operationId) ||
          !path.startsWith('/api/v1/') ||
          MFA_SETUP_ALLOWLIST.includes(operation.operationId)
        ) {
          continue;
        }
        const response = await app.inject({
          method: method.toUpperCase() as 'GET',
          url: path.replaceAll(/\{[^}]+\}/g, ZERO),
          cookies: { erp_session: token },
          headers: { origin: APP_ORIGIN, 'x-company-id': companyId },
          ...(method === 'get' || method === 'delete' ? {} : { payload: {} }),
        });
        expect(response.statusCode, `${method} ${path}`).toBe(403);
        expect(codeOf(response), `${method} ${path}`).toBe('MFA_SETUP_REQUIRED');
        checked.push(operation.operationId);
      }
    }
    expect(checked.length).toBeGreaterThan(150);
    for (const operation of ['getMe', 'getMyMfa']) {
      expect(MFA_SETUP_ALLOWLIST).toContain(operation);
    }
  });

  it('restricts an existing session on its next request once a role is granted', async () => {
    const { user, token } = await plainUser();
    expect((await call(token, 'GET', '/api/v1/me/companies')).statusCode).toBe(200);
    await grantCompanyRole(testDb, companyId, user.id, 'company_admin');
    const next = await call(token, 'GET', '/api/v1/me/companies');
    expect(next.statusCode).toBe(403);
    expect(codeOf(next)).toBe('MFA_SETUP_REQUIRED');
  });

  it('requires 2FA for an admin role in an archived company too', async () => {
    const archived = await insertCompany(testDb.db, { status: 'archived', archivedAt: new Date() });
    const { user, token } = await plainUser();
    await grantCompanyRole(testDb, archived.id, user.id, 'company_admin');
    const me = await call(token, 'GET', '/api/v1/me');
    expect(me.json()).toMatchObject({ mfa: { required: true, setupRequired: true } });
  });

  it('keeps 2FA after a password reset', async () => {
    const { user, token } = await plainUser();
    await setUp(token);
    await asSystem(() =>
      app.get(UsersService).resetPassword(user.id, user.passwordHash ?? '', {
        actorUserId: user.id,
      }),
    );
    expect((await postLogin(app, user.email, TEST_PASSWORD)).json()).toMatchObject({
      status: 'mfa_required',
    });
  });
});

describe('the group reset and the group user views', () => {
  async function superAdmin() {
    const admin = await insertUserWithPassword(testDb.db);
    await grantGroupRole(testDb.db, admin.id);
    const token = await signIn(app, admin.email);
    await setUp(token);
    return { admin, token };
  }

  it('resets another user, revoking every session, and audits the reason', async () => {
    const { admin, token } = await superAdmin();
    const { user, token: targetToken } = await plainUser();
    await setUp(targetToken);

    const tooShort = await call(token, 'POST', `/api/v1/group/users/${user.id}/mfa/reset`, {
      reason: 'hp',
    });
    expect(codeOf(tooShort)).toBe('VALIDATION_FAILED');

    const response = await call(token, 'POST', `/api/v1/group/users/${user.id}/mfa/reset`, {
      reason: '  Lost the phone and the codes  ',
    });
    expect(response.statusCode, response.body).toBe(204);
    expect(await testDb.db.select().from(userMfa).where(eq(userMfa.userId, user.id))).toEqual([]);
    expect((await call(targetToken, 'GET', '/api/v1/me')).statusCode).toBe(401);
    const entries = await audit(user.id);
    expect(entries.find((entry) => entry.action === 'mfa_reset')).toEqual({
      entityType: 'user',
      action: 'mfa_reset',
      metadata: { reason: 'Lost the phone and the codes', revokedSessions: 1 },
    });
    const actors = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select({ actorUserId: auditLogs.actorUserId })
          .from(auditLogs)
          .where(and(eq(auditLogs.entityId, user.id), eq(auditLogs.action, 'mfa_reset'))),
      ),
    );
    expect(actors).toEqual([{ actorUserId: admin.id }]);
    expect((await securityEvents(testDb, user.id)).at(-1)).toEqual({ event: 'mfa_reset' });

    expect(
      codeOf(
        await call(token, 'POST', `/api/v1/group/users/${user.id}/mfa/reset`, {
          reason: 'Once more',
        }),
      ),
    ).toBe('MFA_NOT_ENABLED');
    expect(
      codeOf(
        await call(token, 'POST', `/api/v1/group/users/${admin.id}/mfa/reset`, {
          reason: 'My own phone',
        }),
      ),
    ).toBe('CANNOT_RESET_OWN_MFA');
    const missing = await call(token, 'POST', `/api/v1/group/users/${ZERO}/mfa/reset`, {
      reason: 'Nobody here',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('needs iam.user_mfa.reset', async () => {
    const companyAdmin = await insertUserWithPassword(testDb.db);
    await grantCompanyRole(testDb, companyId, companyAdmin.id, 'company_admin');
    const token = await signIn(app, companyAdmin.email);
    await setUp(token);
    const response = await call(token, 'POST', `/api/v1/group/users/${ZERO}/mfa/reset`, {
      reason: 'Not mine to do',
    });
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe('FORBIDDEN');
  });

  it('shows each user’s 2FA state and filters the admins who still have to set it up', async () => {
    const { token } = await superAdmin();
    const missing = await insertUserWithPassword(testDb.db);
    await grantCompanyRole(testDb, companyId, missing.id, 'hr_admin');
    const { user: plain } = await plainUser();

    const list = await call(token, 'GET', '/api/v1/group/users?limit=100');
    const items = list.json<{ data: { id: string; mfa: string }[] }>().data;
    expect(items.find((item) => item.id === missing.id)?.mfa).toBe('required_missing');
    expect(items.find((item) => item.id === plain.id)?.mfa).toBe('off');
    expect(items.some((item) => item.mfa === 'enabled')).toBe(true);

    const filtered = await call(token, 'GET', '/api/v1/group/users?mfa=required_missing&limit=100');
    const ids = filtered.json<{ data: { id: string; mfa: string }[] }>().data;
    expect(ids.map((item) => item.id)).toContain(missing.id);
    expect(ids.every((item) => item.mfa === 'required_missing')).toBe(true);

    const detail = await call(token, 'GET', `/api/v1/group/users/${missing.id}`);
    expect(detail.json()).toMatchObject({
      mfa: { enabled: false, required: true, enabledAt: null, viewerIsLastSuperAdmin: false },
    });
  });
});

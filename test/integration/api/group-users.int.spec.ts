import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, groupRoleAssignments, users, userTokens } from '../../../src/db/schema';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import { UserAccountsService } from '../../../src/iam/users/user-accounts.service';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  postLogin,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { type CompanyFixture, type Member, setUpCompany } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  type TestDb,
  uniqueEmail,
  uniqueSuffix,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';

const BASE = '/api/v1/group/users';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let admin: Member;
let company: CompanyFixture;

beforeAll(async () => {
  // Own database: LAST_SUPER_ADMIN counts every active super admin in the group.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const row = await insertUserWithPassword(testDb.db, { fullName: 'Aaron Admin' });
  await grantGroupRole(testDb.db, row.id);
  admin = { id: row.id, email: row.email, token: await signIn(app, row.email) };
  company = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;
const call = (
  who: { token: string },
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
): Promise<InjectResponse> => asSession(app, who.token, { method, url });

/** An employee of the company who signed in, with an HR role on top. */
async function employee(): Promise<Member & { employeeId: string; employeeNo: string }> {
  const email = uniqueEmail('target');
  const employeeNo = `E-${uniqueSuffix(6)}`;
  const created = await company.call(company.hr, 'POST', '/api/v1/employees', {
    email,
    fullName: 'Target Person',
    employeeNo,
    employmentType: 'permanent',
    workArrangement: 'office',
    joinDate: '2026-01-05',
  });
  expect(created.statusCode, created.body).toBe(201);
  const { id: employeeId, person } = created.json<{ id: string; person: { id: string } }>();
  await testDb.db
    .update(users)
    .set({ passwordHash: await new PasswordHasher().hash(TEST_PASSWORD) })
    .where(eq(users.id, person.id));
  await grantCompanyRole(testDb, company.companyId, person.id, 'hr_admin');
  return { id: person.id, email, token: await signIn(app, email), employeeId, employeeNo };
}

function entries(userId: string, action: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, 'user'),
            eq(auditLogs.entityId, userId),
            eq(auditLogs.action, action),
          ),
        ),
    ),
  );
}

describe('permissions (IAM-04)', () => {
  it.each([
    ['GET', BASE],
    ['GET', `${BASE}/${ZERO}`],
    ['POST', `${BASE}/${ZERO}/sessions/revoke`],
    ['POST', `${BASE}/${ZERO}/disable`],
    ['POST', `${BASE}/${ZERO}/enable`],
  ] as const)('refuses %s %s without a group role', async (method, url) => {
    for (const who of [company.admin, company.hr, company.outsider]) {
      const response = await call(who, method, url);
      expect(response.statusCode).toBe(403);
      expect(code(response)).toBe('FORBIDDEN');
    }
  });

  it('answers 404 for an unknown user', async () => {
    for (const [method, url] of [
      ['GET', `${BASE}/${ZERO}`],
      ['POST', `${BASE}/${ZERO}/sessions/revoke`],
      ['POST', `${BASE}/${ZERO}/disable`],
      ['POST', `${BASE}/${ZERO}/enable`],
    ] as const) {
      expect((await call(admin, method, url)).statusCode, url).toBe(404);
    }
  });
});

describe('GET /api/v1/group/users (IAM-04)', () => {
  it('lists users with status and last login, filtered by status', async () => {
    const active = await employee();
    const disabled = await insertUserWithPassword(testDb.db, {
      fullName: 'Disabled Person',
      status: 'disabled',
    });
    const all = await call(admin, 'GET', `${BASE}?limit=100`);
    expect(all.statusCode).toBe(200);
    const items = all.json<{ data: { id: string; status: string; lastLoginAt: string | null }[] }>()
      .data;
    expect(items.find((item) => item.id === active.id)).toEqual({
      id: active.id,
      email: active.email,
      fullName: 'Target Person',
      status: 'active',
      lastLoginAt: expect.any(String),
      // OPS-05: HR Admin requires 2FA (enforcement is off in this app, but the state shows).
      mfa: 'required_missing',
    });
    expect(items.find((item) => item.id === disabled.id)).toMatchObject({
      status: 'disabled',
      lastLoginAt: null,
      mfa: 'off',
    });

    const onlyDisabled = await call(admin, 'GET', `${BASE}?status=disabled&limit=100`);
    const ids = onlyDisabled.json<{ data: { id: string; status: string }[] }>().data;
    expect(ids.every((item) => item.status === 'disabled')).toBe(true);
    expect(ids.map((item) => item.id)).toContain(disabled.id);
    expect((await call(admin, 'GET', `${BASE}?status=gone`)).statusCode).toBe(422);
  });
});

describe('GET /api/v1/group/users/{id} (IAM-04)', () => {
  it('shows the status, companies with roles and employment, and active sessions', async () => {
    const target = await employee();
    const response = await call(admin, 'GET', `${BASE}/${target.id}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      id: target.id,
      email: target.email,
      fullName: 'Target Person',
      phone: null,
      avatarUrl: null,
      locale: 'id',
      status: 'active',
      lastLoginAt: expect.any(String),
      createdAt: expect.any(String),
      groupRoles: [],
      companies: [
        {
          company: expect.objectContaining({ id: company.companyId, status: 'active' }),
          roles: ['hr_admin'],
          employment: {
            id: target.employeeId,
            employeeNo: target.employeeNo,
            joinDate: '2026-01-05',
            endDate: null,
            departmentName: null,
            primaryPositionTitle: null,
          },
        },
      ],
      sessions: [
        expect.objectContaining({
          id: expect.any(String),
          device: expect.objectContaining({ kind: expect.any(String) }),
        }),
      ],
      mfa: { enabled: false, required: true, enabledAt: null, viewerIsLastSuperAdmin: true },
    });
    const self = (await call(admin, 'GET', `${BASE}/${admin.id}`)).json();
    expect(self).toMatchObject({
      groupRoles: ['group_super_admin'],
      companies: [],
      mfa: { required: true },
    });
  });
});

describe('POST /api/v1/group/users/{id}/sessions/revoke (IAM-04)', () => {
  it('signs the user out everywhere, audited with the count', async () => {
    const target = await employee();
    const second = await signIn(app, target.email);
    const response = await call(admin, 'POST', `${BASE}/${target.id}/sessions/revoke`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ revoked: 2 });
    for (const token of [target.token, second]) {
      expect((await asSession(app, token, { method: 'GET', url: '/api/v1/me' })).statusCode).toBe(
        401,
      );
    }
    expect(await entries(target.id, 'sessions_revoked')).toEqual([
      expect.objectContaining({ actorUserId: admin.id, metadata: { count: 2 } }),
    ]);
    // The account itself stays active.
    expect((await postLogin(app, target.email, TEST_PASSWORD)).statusCode).toBe(200);
  });
});

describe('disable and enable (IAM-04)', () => {
  it('disables the account: sessions and tokens revoked, sign-in refused, data kept', async () => {
    const target = await employee();
    const [token] = await testDb.db
      .insert(userTokens)
      .values({
        userId: target.id,
        purpose: 'password_reset',
        tokenHash: Buffer.alloc(32, Math.floor(Math.random() * 255)),
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning({ id: userTokens.id });

    const response = await call(admin, 'POST', `${BASE}/${target.id}/disable`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'disabled',
      sessions: [],
      companies: [expect.objectContaining({ roles: ['hr_admin'] })],
    });
    expect(
      (await asSession(app, target.token, { method: 'GET', url: '/api/v1/me' })).statusCode,
    ).toBe(401);
    const login = await postLogin(app, target.email, TEST_PASSWORD);
    expect(login.statusCode).toBe(403);
    expect(code(login)).toBe('ACCOUNT_DISABLED');
    const [tokenRow] = await testDb.db
      .select({ revokedAt: userTokens.revokedAt })
      .from(userTokens)
      .where(eq(userTokens.id, token?.id ?? ''));
    expect(tokenRow?.revokedAt).toBeInstanceOf(Date);
    expect(await entries(target.id, 'disable')).toEqual([
      expect.objectContaining({
        actorUserId: admin.id,
        changes: { status: { from: 'active', to: 'disabled' } },
        metadata: { revokedSessions: 1, revokedTokens: 1 },
      }),
    ]);

    // HR sees "Nonaktif": the account status disabled wins, and the list filters on it.
    const detail = await company.call(company.hr, 'GET', `/api/v1/employees/${target.employeeId}`);
    expect(detail.json()).toMatchObject({ accountStatus: 'disabled' });
    const list = await company.call(
      company.hr,
      'GET',
      '/api/v1/employees?accountStatus=disabled&limit=100',
    );
    expect(list.json<{ data: { id: string }[] }>().data.map((item) => item.id)).toEqual([
      target.employeeId,
    ]);

    // Disabling again changes nothing.
    expect((await call(admin, 'POST', `${BASE}/${target.id}/disable`)).statusCode).toBe(200);
    expect(await entries(target.id, 'disable')).toHaveLength(1);

    const enabled = await call(admin, 'POST', `${BASE}/${target.id}/enable`);
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ status: 'active', sessions: [] });
    expect(
      (await asSession(app, target.token, { method: 'GET', url: '/api/v1/me' })).statusCode,
    ).toBe(401);
    expect((await postLogin(app, target.email, TEST_PASSWORD)).statusCode).toBe(200);
    expect(await entries(target.id, 'enable')).toEqual([
      expect.objectContaining({ changes: { status: { from: 'disabled', to: 'active' } } }),
    ]);
  });

  it('refuses to disable the own account', async () => {
    const response = await call(admin, 'POST', `${BASE}/${admin.id}/disable`);
    expect(response.statusCode).toBe(422);
    expect(code(response)).toBe('CANNOT_DISABLE_SELF');
  });

  it('counts only active Group Super Admins for LAST_SUPER_ADMIN', async () => {
    const second = await insertUserWithPassword(testDb.db, { fullName: 'Second Admin' });
    await grantGroupRole(testDb.db, second.id);
    // Two active super admins: one may disable the other.
    expect((await call(admin, 'POST', `${BASE}/${second.id}/disable`)).statusCode).toBe(200);

    // Now the caller is the only active one: disabling them (from a job or the CLI, since a
    // super admin cannot disable themselves) is refused.
    const accounts = app.get(UserAccountsService);
    await expect(asSystem(() => accounts.disable(admin.id))).rejects.toMatchObject({
      problem: { status: 422, code: 'LAST_SUPER_ADMIN' },
    });

    // IAM-05 counts the same way: the active admin's assignment cannot go, the disabled one's can.
    const assignments = await testDb.db
      .select({ id: groupRoleAssignments.id, userId: groupRoleAssignments.userId })
      .from(groupRoleAssignments);
    const own = assignments.find((row) => row.userId === admin.id);
    const disabledOne = assignments.find((row) => row.userId === second.id);
    const refused = await call(admin, 'DELETE', `/api/v1/group/role-assignments/${own?.id}`);
    expect(refused.statusCode).toBe(409);
    expect(code(refused)).toBe('LAST_SUPER_ADMIN');
    const removed = await call(
      admin,
      'DELETE',
      `/api/v1/group/role-assignments/${disabledOne?.id}`,
    );
    expect(removed.statusCode).toBe(204);
  });
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, users } from '../../../src/db/schema';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import { localDate } from '../../../src/people/employment-rules';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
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

const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let app: NestFastifyApplication;
let testDb: TestDb;
/** A: active employment plus an ended one (rehired). B: active. C: role only. D: ended only. E: ended plus a role. */
let a: CompanyFixture;
let b: CompanyFixture;
let c: CompanyFixture;
let d: CompanyFixture;
let e: CompanyFixture;
let person: Member;
let positionId: string;
let departmentId: string;
const ids: Record<string, string> = {};

const today = () => localDate('Asia/Jakarta');
const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

async function hire(fixture: CompanyFixture, email: string, payload: Record<string, unknown> = {}) {
  const response = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
    email,
    fullName: 'Multi Company Person',
    employeeNo: `E-${uniqueSuffix(6)}`,
    employmentType: 'permanent',
    workArrangement: 'office',
    joinDate: '2024-01-02',
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

async function endEmployment(fixture: CompanyFixture, employeeId: string) {
  const response = await fixture.call(fixture.hr, 'POST', `/api/v1/employees/${employeeId}/end`, {
    endDate: today(),
    endReason: 'resigned',
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ status: 'ended' });
}

interface MyCompany {
  company: { id: string; code: string; displayName: string; logoUrl: string | null };
  roles: string[];
  isDefault: boolean;
  employment: Record<string, unknown> | null;
  endedEmployments: Record<string, unknown>[];
}

async function myCompanies(who: { token: string }): Promise<MyCompany[]> {
  const response = await asSession(app, who.token, { method: 'GET', url: '/api/v1/me/companies' });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ data: MyCompany[] }>().data;
}

async function me(who: { token: string }) {
  const response = await asSession(app, who.token, { method: 'GET', url: '/api/v1/me' });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ defaultCompanyId: string | null; companies: { id: string }[] }>();
}

function setDefault(who: { token: string }, companyId: string | null) {
  return asSession(app, who.token, {
    method: 'PUT',
    url: '/api/v1/me/default-company',
    payload: { companyId },
  });
}

function defaultEntries(userId: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select({ changes: auditLogs.changes, metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, 'user'),
            eq(auditLogs.entityId, userId),
            eq(auditLogs.action, 'update'),
          ),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  [a, b, c, d, e] = await Promise.all([
    setUpCompany(app, testDb),
    setUpCompany(app, testDb),
    setUpCompany(app, testDb),
    setUpCompany(app, testDb),
    setUpCompany(app, testDb),
  ]);
  const email = uniqueEmail('multi');
  const department = await a.call(a.admin, 'POST', '/api/v1/departments', {
    name: 'Keuangan',
    code: `FIN-${uniqueSuffix(4)}`.toUpperCase(),
  });
  departmentId = department.json<{ id: string }>().id;
  const position = await a.call(a.admin, 'POST', '/api/v1/positions', {
    title: 'Staf Keuangan',
    code: `FIN-STF-${uniqueSuffix(4)}`.toUpperCase(),
    departmentId,
  });
  positionId = position.json<{ id: string }>().id;

  ids.aOld = await hire(a, email, { departmentId, positions: [{ positionId, isPrimary: true }] });
  await endEmployment(a, ids.aOld);
  ids.aNew = await hire(a, email, {
    departmentId,
    joinDate: today(),
    positions: [{ positionId, isPrimary: true }],
  });
  ids.b = await hire(b, email, { employmentType: 'contract', contractEndDate: '2027-12-31' });
  ids.d = await hire(d, email);
  await endEmployment(d, ids.d);
  ids.e = await hire(e, email);
  await endEmployment(e, ids.e);

  const [account] = await testDb.db.select().from(users).where(eq(users.email, email));
  if (account === undefined) {
    throw new Error('the person was not created');
  }
  await grantCompanyRole(testDb, c.companyId, account.id, 'hr_admin');
  await grantCompanyRole(testDb, e.companyId, account.id, 'company_admin');
  await testDb.db
    .update(users)
    .set({ passwordHash: await new PasswordHasher().hash(TEST_PASSWORD) })
    .where(eq(users.id, account.id));
  person = { id: account.id, email, token: await signIn(app, email) };
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
});

describe('GET /api/v1/me/companies (PPL-02)', () => {
  it('lists the same companies as /me, with roles, the employment and the history', async () => {
    const list = await myCompanies(person);
    const byId = new Map(list.map((item) => [item.company.id, item]));
    expect(list.map((item) => item.company.id)).toEqual(
      (await me(person)).companies.map((company) => company.id),
    );
    expect([...byId.keys()].sort()).toEqual(
      [a.companyId, b.companyId, c.companyId, e.companyId].sort(),
    );

    expect(byId.get(a.companyId)).toMatchObject({
      roles: ['employee'],
      isDefault: false,
      employment: {
        id: ids.aNew,
        status: 'active',
        employmentType: 'permanent',
        joinDate: today(),
        endDate: null,
        department: { id: departmentId, name: 'Keuangan' },
        primaryPosition: { id: positionId, title: 'Staf Keuangan' },
      },
      endedEmployments: [
        {
          id: ids.aOld,
          status: 'ended',
          joinDate: '2024-01-02',
          endDate: today(),
          endReason: 'resigned',
          primaryPosition: { id: positionId, title: 'Staf Keuangan' },
        },
      ],
    });
    expect(byId.get(b.companyId)).toMatchObject({
      roles: ['employee'],
      employment: { id: ids.b, employmentType: 'contract', department: null },
      endedEmployments: [],
    });
    expect(byId.get(c.companyId)).toMatchObject({
      roles: ['hr_admin'],
      employment: null,
      endedEmployments: [],
    });
    // Still a member through the role, so the ended employment shows as history.
    expect(byId.get(e.companyId)).toMatchObject({
      roles: ['company_admin'],
      employment: null,
      endedEmployments: [{ id: ids.e, status: 'ended' }],
    });
  });

  it('shows nothing about a company the person cannot open', async () => {
    const list = await myCompanies(person);
    expect(list.some((item) => item.company.id === d.companyId)).toBe(false);
    expect(JSON.stringify(list)).not.toContain(ids.d);
  });

  it('lists every company for a Group Super Admin, mostly without role or employment', async () => {
    const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
    await grantGroupRole(testDb.db, admin.id);
    const list = await myCompanies({ token: await signIn(app, admin.email) });
    for (const fixture of [a, b, c, d, e]) {
      expect(list.find((item) => item.company.id === fixture.companyId)).toMatchObject({
        roles: [],
        employment: null,
        endedEmployments: [],
      });
    }
  });

  it('needs a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/me/companies' });
    expect(response.statusCode).toBe(401);
  });
});

describe('the default company (PPL-02)', () => {
  it('sets and clears the default company, audited', async () => {
    expect((await me(person)).defaultCompanyId).toBeNull();
    const saved = await setDefault(person, b.companyId);
    expect(saved.statusCode, saved.body).toBe(204);
    expect((await me(person)).defaultCompanyId).toBe(b.companyId);
    const list = await myCompanies(person);
    expect(list.filter((item) => item.isDefault).map((item) => item.company.id)).toEqual([
      b.companyId,
    ]);

    // Setting the same company again writes nothing.
    expect((await setDefault(person, b.companyId)).statusCode).toBe(204);
    expect((await setDefault(person, null)).statusCode).toBe(204);
    expect((await me(person)).defaultCompanyId).toBeNull();
    expect(await defaultEntries(person.id)).toEqual([
      { changes: { defaultCompanyId: { from: null, to: b.companyId } }, metadata: null },
      { changes: { defaultCompanyId: { from: b.companyId, to: null } }, metadata: null },
    ]);
  });

  it('refuses a company the person cannot open', async () => {
    for (const companyId of [d.companyId, ZERO]) {
      const response = await setDefault(person, companyId);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        code: 'COMPANY_NOT_AVAILABLE',
        errors: [{ path: 'companyId', code: 'COMPANY_NOT_AVAILABLE' }],
      });
    }
    for (const payload of [{}, { companyId: 'df18' }, { companyId: null, extra: true }]) {
      const response = await asSession(app, person.token, {
        method: 'PUT',
        url: '/api/v1/me/default-company',
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      expect(code(response)).toBe('VALIDATION_FAILED');
    }
  });

  it('ignores and clears a default the person can no longer open, on the next /me', async () => {
    const email = uniqueEmail('leaver');
    const employeeId = await hire(b, email);
    await hire(a, email);
    await testDb.db
      .update(users)
      .set({ passwordHash: await new PasswordHasher().hash(TEST_PASSWORD) })
      .where(eq(users.email, email));
    const leaver = { token: await signIn(app, email) };
    const [account] = await testDb.db.select().from(users).where(eq(users.email, email));
    expect((await setDefault(leaver, b.companyId)).statusCode).toBe(204);

    await endEmployment(b, employeeId);
    const after = await me(leaver);
    expect(after.defaultCompanyId).toBeNull();
    expect(after.companies.map((company) => company.id)).toEqual([a.companyId]);
    const [row] = await testDb.db
      .select({ defaultCompanyId: users.defaultCompanyId })
      .from(users)
      .where(eq(users.email, email));
    expect(row?.defaultCompanyId).toBeNull();
    expect(await defaultEntries(account?.id ?? '')).toEqual([
      { changes: { defaultCompanyId: { from: null, to: b.companyId } }, metadata: null },
      {
        changes: { defaultCompanyId: { from: b.companyId, to: null } },
        metadata: { reason: 'default_company_unavailable' },
      },
    ]);
  });
});

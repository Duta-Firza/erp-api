import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, companyRoleAssignments } from '../../../src/db/schema';
import {
  PERMISSION_CODES,
  permissionScope,
  rolePermissions,
} from '../../../src/iam/access/permission-catalog';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  insertCompany,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { TenantProbeModule } from '../../support/tenant-probe.module';

const ZERO = '0190a6f0-0000-7000-8000-000000000000';
const COMPANY_PERMISSIONS = PERMISSION_CODES.filter((code) => permissionScope(code) === 'company');

interface Person {
  readonly id: string;
  readonly email: string;
  token: string;
}

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
const company = { a: '', b: '', c: '', d: '' };
let superAdmin: Person;
let adminA: Person;
let hrA: Person;
let adminB: Person;
let mixed: Person;
let outsider: Person;
let memberC: Person;
let adminD: Person;

async function person(name: string): Promise<Person> {
  const user = await insertUserWithPassword(testDb.db, { fullName: name });
  return { id: user.id, email: user.email, token: '' };
}

beforeAll(async () => {
  // Own database: /me of a super admin lists every company in the group.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl, imports: [TenantProbeModule] });
  testDb = createTestDb(database.appUrl);

  company.a = (await insertCompany(testDb.db, { code: 'ALPHA', brandColor: '#112233' })).id;
  company.b = (await insertCompany(testDb.db, { code: 'BRAVO' })).id;
  company.c = (
    await insertCompany(testDb.db, { code: 'CHARLIE', status: 'archived', archivedAt: new Date() })
  ).id;
  company.d = (await insertCompany(testDb.db, { code: 'DELTA' })).id;

  superAdmin = await person('Super Admin');
  await grantGroupRole(testDb.db, superAdmin.id);
  adminA = await person('Admin Alpha');
  await grantCompanyRole(testDb, company.a, adminA.id, 'company_admin');
  hrA = await person('Hr Alpha');
  await grantCompanyRole(testDb, company.a, hrA.id, 'hr_admin');
  adminB = await person('Admin Bravo');
  await grantCompanyRole(testDb, company.b, adminB.id, 'company_admin');
  mixed = await person('Mixed Roles');
  await grantCompanyRole(testDb, company.b, mixed.id, 'company_admin');
  await grantCompanyRole(testDb, company.a, mixed.id, 'hr_admin');
  outsider = await person('Outsider');
  memberC = await person('Member Charlie');
  await grantCompanyRole(testDb, company.c, memberC.id, 'company_admin');
  adminD = await person('Admin Delta');
  await grantCompanyRole(testDb, company.d, adminD.id, 'company_admin');

  for (const p of [superAdmin, adminA, hrA, adminB, mixed, outsider, memberC, adminD]) {
    p.token = await signIn(app, p.email);
  }
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

function call(
  who: Person,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  companyId?: string,
  payload?: unknown,
): Promise<InjectResponse> {
  return asSession(app, who.token, {
    method,
    url,
    ...(companyId === undefined ? {} : { headers: { 'x-company-id': companyId } }),
    ...(payload === undefined ? {} : { payload }),
  });
}

const codeOf = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function accessEntries(companyId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'tenant'), eq(auditLogs.companyId, companyId))),
    ),
  );
}

describe('tenant guard error matrix (GET /api/v1/company)', () => {
  it.each([
    ['no X-Company-Id', () => [adminA, undefined] as const, 'TENANT_REQUIRED'],
    ['a malformed ID', () => [adminA, 'not-a-uuid'] as const, 'TENANT_FORBIDDEN'],
    ['an unknown company', () => [adminA, ZERO] as const, 'TENANT_FORBIDDEN'],
    [
      'a company the user is not a member of',
      () => [adminB, company.a] as const,
      'TENANT_FORBIDDEN',
    ],
    [
      'an archived company, for a non-member',
      () => [outsider, company.c] as const,
      'TENANT_FORBIDDEN',
    ],
    ['an archived company, for a member', () => [memberC, company.c] as const, 'COMPANY_ARCHIVED'],
  ])('returns 403 for %s', async (_label, args, expected) => {
    const [who, companyId] = args();
    const response = await call(who, 'GET', '/api/v1/company', companyId);
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe(expected);
  });

  it('returns 401 before the tenant check without a session', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/company',
      headers: { 'x-company-id': company.a },
    });
    expect(response.statusCode).toBe(401);
  });

  it('serves a member, and a Group Super Admin even for an archived company', async () => {
    const member = await call(adminA, 'GET', '/api/v1/company', company.a);
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({ id: company.a, code: 'ALPHA', brandColor: '#112233' });
    const archived = await call(superAdmin, 'GET', '/api/v1/company', company.c);
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ id: company.c, status: 'archived' });
  });

  it('runs the handler in a tenant transaction for the requested company and user', async () => {
    const response = await call(hrA, 'GET', '/api/v1/test-tenant-probe', company.a.toUpperCase());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      context: { kind: 'tenant', companyId: company.a },
      settings: { company: company.a, user: hrA.id },
    });
  });
});

describe('super-admin tenant access audit', () => {
  it('writes one tenant · access entry per session, company and day', async () => {
    const before = (await accessEntries(company.b)).length;
    await call(superAdmin, 'GET', '/api/v1/company', company.b);
    await call(superAdmin, 'GET', '/api/v1/roles', company.b);
    const entries = await accessEntries(company.b);
    expect(entries.length - before).toBe(1);
    expect(entries.at(-1)).toMatchObject({
      action: 'access',
      entityId: company.b,
      actorUserId: superAdmin.id,
      companyId: company.b,
    });

    const secondSession = await signIn(app, superAdmin.email);
    await asSession(app, secondSession, {
      method: 'GET',
      url: '/api/v1/company',
      headers: { 'x-company-id': company.b },
    });
    expect((await accessEntries(company.b)).length - before).toBe(2);
  });

  it('writes nothing for members', async () => {
    await call(adminD, 'GET', '/api/v1/company', company.d);
    expect(await accessEntries(company.d)).toEqual([]);
  });
});

describe('GET /api/v1/me (ORG-03)', () => {
  type MeCompany = {
    id: string;
    code: string;
    status: string;
    roles: string[];
    permissions: string[];
  };
  const companiesOf = async (who: Person) =>
    (await call(who, 'GET', '/api/v1/me')).json<{ companies: MeCompany[] }>().companies;

  it('lists the companies of a member with roles and effective permissions', async () => {
    expect(await companiesOf(adminA)).toEqual([
      {
        id: company.a,
        code: 'ALPHA',
        displayName: 'Test ALPHA',
        brandColor: '#112233',
        logoUrl: null,
        status: 'active',
        roles: ['company_admin'],
        permissions: [...rolePermissions('company_admin')].sort(),
        // APR-02: a Company Admin holds approvals.request.read.
        canApprove: true,
      },
    ]);
    const mixedCompanies = await companiesOf(mixed);
    expect(mixedCompanies.map((c) => [c.code, c.roles])).toEqual([
      ['ALPHA', ['hr_admin']],
      ['BRAVO', ['company_admin']],
    ]);
    expect(mixedCompanies[0]?.permissions).not.toContain('iam.role_assignment.manage');
  });

  it('hides archived companies from members and lists every company for a super admin', async () => {
    expect(await companiesOf(memberC)).toEqual([]);
    expect(await companiesOf(outsider)).toEqual([]);
    const all = await companiesOf(superAdmin);
    expect(all.map((c) => [c.code, c.status])).toEqual(
      expect.arrayContaining([
        ['ALPHA', 'active'],
        ['BRAVO', 'active'],
        ['CHARLIE', 'archived'],
        ['DELTA', 'active'],
      ]),
    );
    expect(all.every((c) => c.roles.length === 0)).toBe(true);
    expect(all[0]?.permissions).toEqual(COMPANY_PERMISSIONS);
  });

  it('shows a company assigned through ORG-02 on the next /me', async () => {
    const newcomer = await person('Newcomer');
    newcomer.token = await signIn(app, newcomer.email);
    expect(await companiesOf(newcomer)).toEqual([]);
    const assigned = await asSession(app, superAdmin.token, {
      method: 'POST',
      url: `/api/v1/group/companies/${company.d}/admins`,
      payload: { userId: newcomer.id },
    });
    expect(assigned.statusCode).toBe(201);
    expect((await companiesOf(newcomer)).map((c) => [c.code, c.roles])).toEqual([
      ['DELTA', ['company_admin']],
    ]);
  });
});

describe('company roles and role assignments (IAM-05)', () => {
  it('lists the company roles with their permissions', async () => {
    const response = await call(hrA, 'GET', '/api/v1/roles', company.a);
    expect(response.statusCode).toBe(200);
    expect(response.json<{ data: { code: string; assignable: boolean }[] }>().data).toEqual([
      expect.objectContaining({ code: 'company_admin', assignable: true }),
      expect.objectContaining({ code: 'hr_admin', assignable: true }),
      { code: 'employee', permissions: [...rolePermissions('employee')].sort(), assignable: false },
    ]);
  });

  it('lists the people with roles, filterable by role', async () => {
    const response = await call(adminA, 'GET', '/api/v1/role-assignments', company.a);
    const people = response.json<{
      data: { user: { fullName: string }; roles: { roleCode: string }[] }[];
    }>().data;
    expect(people.map((p) => [p.user.fullName, p.roles.map((r) => r.roleCode)])).toEqual([
      ['Admin Alpha', ['company_admin']],
      ['Hr Alpha', ['hr_admin']],
      ['Mixed Roles', ['hr_admin']],
    ]);
    const admins = await call(
      adminA,
      'GET',
      '/api/v1/role-assignments?roleCode=company_admin',
      company.a,
    );
    expect(admins.json<{ data: unknown[] }>().data).toHaveLength(1);
  });

  it('assigns roles to members only, audited with the company', async () => {
    const created = await call(adminA, 'POST', '/api/v1/role-assignments', company.a, {
      userId: hrA.id,
      roleCode: 'company_admin',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      roleCode: 'company_admin',
      user: { id: hrA.id },
      createdBy: adminA.id,
    });

    const duplicate = await call(adminA, 'POST', '/api/v1/role-assignments', company.a, {
      userId: hrA.id,
      roleCode: 'company_admin',
    });
    expect(codeOf(duplicate)).toBe('ROLE_ALREADY_ASSIGNED');

    for (const userId of [outsider.id, adminB.id, ZERO]) {
      const response = await call(adminA, 'POST', '/api/v1/role-assignments', company.a, {
        userId,
        roleCode: 'hr_admin',
      });
      expect(response.statusCode).toBe(422);
      expect(problemSchema.parse(response.json())).toMatchObject({
        code: 'USER_NOT_MEMBER',
        errors: [{ path: 'userId' }],
      });
    }
    const employee = await call(adminA, 'POST', '/api/v1/role-assignments', company.a, {
      userId: hrA.id,
      roleCode: 'employee',
    });
    expect(codeOf(employee)).toBe('VALIDATION_FAILED');

    const entries = await asSystem(() =>
      testDb.dbContext.withTenant(company.a, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'role_assignment'), eq(auditLogs.actorUserId, adminA.id)),
          ),
      ),
    );
    expect(entries).toEqual([expect.objectContaining({ action: 'create', companyId: company.a })]);
  });

  it('does not count a role from another company', async () => {
    // Company Admin in BRAVO, only HR Admin in ALPHA.
    const response = await call(mixed, 'POST', '/api/v1/role-assignments', company.a, {
      userId: hrA.id,
      roleCode: 'hr_admin',
    });
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe('FORBIDDEN');
  });

  it('refuses to let a Company Admin remove the last Company Admin, but lets a super admin', async () => {
    const [own] = await asSystem(() =>
      testDb.dbContext.withTenant(company.d, (tx) =>
        tx
          .select()
          .from(companyRoleAssignments)
          .where(
            and(
              eq(companyRoleAssignments.companyId, company.d),
              eq(companyRoleAssignments.userId, adminD.id),
            ),
          ),
      ),
    );
    // ORG-02 added a second admin to DELTA above; remove it first so adminD is the last one.
    const others = await asSystem(() =>
      testDb.dbContext.withTenant(company.d, (tx) =>
        tx
          .select()
          .from(companyRoleAssignments)
          .where(eq(companyRoleAssignments.companyId, company.d)),
      ),
    );
    for (const other of others.filter((row) => row.id !== own?.id)) {
      expect(
        (await call(superAdmin, 'DELETE', `/api/v1/role-assignments/${other.id}`, company.d))
          .statusCode,
      ).toBe(204);
    }
    const refused = await call(adminD, 'DELETE', `/api/v1/role-assignments/${own?.id}`, company.d);
    expect(refused.statusCode).toBe(409);
    expect(codeOf(refused)).toBe('LAST_COMPANY_ADMIN');
    const allowed = await call(
      superAdmin,
      'DELETE',
      `/api/v1/role-assignments/${own?.id}`,
      company.d,
    );
    expect(allowed.statusCode).toBe(204);
  });

  it('isolates companies over HTTP', async () => {
    const [assignment] = await asSystem(() =>
      testDb.dbContext.withTenant(company.a, (tx) =>
        tx
          .select()
          .from(companyRoleAssignments)
          .where(eq(companyRoleAssignments.companyId, company.a)),
      ),
    );
    // Not a member of BRAVO.
    expect(codeOf(await call(adminA, 'GET', '/api/v1/role-assignments', company.b))).toBe(
      'TENANT_FORBIDDEN',
    );
    // A super admin in BRAVO cannot see or delete ALPHA's assignments.
    const listed = await call(superAdmin, 'GET', '/api/v1/role-assignments', company.b);
    const ids = listed
      .json<{ data: { roles: { id: string }[] }[] }>()
      .data.flatMap((p) => p.roles.map((r) => r.id));
    expect(ids).not.toContain(assignment?.id);
    const remove = await call(
      superAdmin,
      'DELETE',
      `/api/v1/role-assignments/${assignment?.id}`,
      company.b,
    );
    expect(remove.statusCode).toBe(404);
    const still = await asSystem(() =>
      testDb.dbContext.withTenant(company.a, (tx) =>
        tx
          .select()
          .from(companyRoleAssignments)
          .where(eq(companyRoleAssignments.id, assignment?.id ?? '')),
      ),
    );
    expect(still).toHaveLength(1);
  });
});

describe('permission matrix by system role', () => {
  const matrix: [string, () => Person, number[]][] = [
    // [GET /company, GET /roles, GET /role-assignments, POST /role-assignments, GET /group/companies]
    ['Group Super Admin', () => superAdmin, [200, 200, 200, 422, 200]],
    ['Company Admin', () => adminA, [200, 200, 200, 422, 403]],
    // HR Admin in ALPHA (and Company Admin in BRAVO, which must not count here).
    ['HR Admin', () => mixed, [200, 200, 200, 403, 403]],
    ['no role (not a member)', () => outsider, [403, 403, 403, 403, 403]],
  ];

  it.each(matrix)('%s', async (_label, who, expected) => {
    const actor = who();
    const statuses = [
      (await call(actor, 'GET', '/api/v1/company', company.a)).statusCode,
      (await call(actor, 'GET', '/api/v1/roles', company.a)).statusCode,
      (await call(actor, 'GET', '/api/v1/role-assignments', company.a)).statusCode,
      // A non-member target: 422 when the caller may manage roles, 403 otherwise.
      (
        await call(actor, 'POST', '/api/v1/role-assignments', company.a, {
          userId: outsider.id,
          roleCode: 'hr_admin',
        })
      ).statusCode,
      (await call(actor, 'GET', '/api/v1/group/companies')).statusCode,
    ];
    expect(statuses).toEqual(expected);
  });
});

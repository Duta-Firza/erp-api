import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, users } from '../../../src/db/schema';
import { rolePermissions } from '../../../src/iam/access/permission-catalog';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import { EmployeesService } from '../../../src/people/employees/employees.service';
import { localDate } from '../../../src/people/employment-rules';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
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

const URL = '/api/v1/employees';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';
const DAY = 24 * 60 * 60 * 1000;

let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
let superAdmin: Member;

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdmin = { id: admin.id, email: admin.email, token: await signIn(app, admin.email) };
});

afterAll(async () => {
  await app.close();
  await testDb.close();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());
const today = () => localDate('Asia/Jakarta');
const dateIn = (days: number) => localDate('Asia/Jakarta', new Date(Date.now() + days * DAY));

interface Employee {
  id: string;
  employeeNo: string;
  status: 'active' | 'ended';
  person: { id: string; email: string; fullName: string; phone: string | null };
  personDataEditable: boolean;
  departmentId: string | null;
  managerEmployeeId: string | null;
  manager: { id: string; fullName: string } | null;
  endDate: string | null;
  endReason: string | null;
  positions: {
    id: string;
    positionId: string;
    isPrimary: boolean;
    startDate: string;
    endDate: string | null;
    active: boolean;
  }[];
  linkedExistingAccount?: boolean;
}

function newEmployee(payload: Record<string, unknown> = {}) {
  return {
    email: uniqueEmail('employee'),
    fullName: `Employee ${uniqueSuffix(4)}`,
    employeeNo: `E-${uniqueSuffix(6)}`,
    employmentType: 'permanent',
    workArrangement: 'office',
    joinDate: '2026-01-05',
    ...payload,
  };
}

async function hire(
  fixture: CompanyFixture,
  payload: Record<string, unknown> = {},
): Promise<Employee> {
  const response = await fixture.call(fixture.hr, 'POST', URL, newEmployee(payload));
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Employee>();
}

async function create(fixture: CompanyFixture, path: string, payload: Record<string, unknown>) {
  const response = await fixture.call(fixture.admin, 'POST', path, payload);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>();
}

const position = (fixture: CompanyFixture) =>
  create(fixture, '/api/v1/positions', {
    title: `Position ${uniqueSuffix(4)}`,
    code: `P-${uniqueSuffix(6)}`.toUpperCase(),
  });
const department = (fixture: CompanyFixture) =>
  create(fixture, '/api/v1/departments', {
    name: `Department ${uniqueSuffix(4)}`,
    code: `D-${uniqueSuffix(6)}`.toUpperCase(),
  });

/** Signs the employee's account in with a password, so it can call the API itself. */
async function signInAs(employee: Employee): Promise<Member> {
  await testDb.db
    .update(users)
    .set({ passwordHash: await new PasswordHasher().hash('correct-horse-battery-staple') })
    .where(eq(users.id, employee.person.id));
  return {
    id: employee.person.id,
    email: employee.person.email,
    token: await signIn(app, employee.person.email),
  };
}

function companyEntries(fixture: CompanyFixture, entityType: string, entityId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(fixture.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.companyId, fixture.companyId),
            eq(auditLogs.entityType, entityType),
            eq(auditLogs.entityId, entityId),
          ),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('POST /api/v1/employees', () => {
  it('creates an account without a password and the employee, audited together', async () => {
    await a.call(a.admin, 'PATCH', '/api/v1/company-settings', { defaultLocale: 'en' });
    const employee = await hire(a, { phone: '0812 3456 7890', fullName: 'Rina Wijaya' });
    await a.call(a.admin, 'PATCH', '/api/v1/company-settings', { defaultLocale: 'id' });
    expect(employee).toMatchObject({
      status: 'active',
      linkedExistingAccount: false,
      personDataEditable: true,
      person: { fullName: 'Rina Wijaya', phone: '+6281234567890' },
      positions: [],
    });
    const [user] = await testDb.db.select().from(users).where(eq(users.id, employee.person.id));
    expect(user).toMatchObject({ passwordHash: null, locale: 'en', activeEmploymentCount: 1 });
    expect(await companyEntries(a, 'user', employee.person.id)).toEqual([
      expect.objectContaining({ action: 'create', actorUserId: a.hr.id }),
    ]);
    expect(await companyEntries(a, 'employee', employee.id)).toEqual([
      expect.objectContaining({
        action: 'create',
        actorUserId: a.hr.id,
        metadata: { linkedExistingAccount: false },
      }),
    ]);
  });

  it('rolls back the new account when the employee cannot be created', async () => {
    const email = uniqueEmail('rollback');
    const response = await a.call(
      a.hr,
      'POST',
      URL,
      newEmployee({ email, positions: [{ positionId: ZERO, isPrimary: true }] }),
    );
    expect(response.statusCode).toBe(422);
    expect(problem(response)).toMatchObject({
      code: 'POSITION_NOT_FOUND',
      errors: [{ path: 'positions.0.positionId' }],
    });
    expect(await testDb.db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });

  it('links an existing account without revealing its other companies', async () => {
    const inB = await hire(b, { fullName: 'Shared Person' });
    const response = await a.call(
      a.hr,
      'POST',
      URL,
      newEmployee({ email: inB.person.email.toUpperCase(), fullName: 'Another Name' }),
    );
    expect(response.statusCode, response.body).toBe(201);
    const linked = response.json<Employee>();
    expect(linked).toMatchObject({
      linkedExistingAccount: true,
      personDataEditable: false,
      person: { id: inB.person.id, fullName: 'Shared Person' },
    });
    expect(response.body).not.toContain(b.companyId);
    expect(response.body).not.toContain(inB.id);
    const [user] = await testDb.db.select().from(users).where(eq(users.id, inB.person.id));
    expect(user?.activeEmploymentCount).toBe(2);

    const again = await a.call(a.hr, 'POST', URL, newEmployee({ email: inB.person.email }));
    expect(again.statusCode).toBe(409);
    expect(problem(again).code).toBe('EMPLOYEE_ALREADY_ACTIVE');
  });

  it('refuses a taken employee number, and bad references and contract dates', async () => {
    const first = await hire(a);
    const taken = await a.call(a.hr, 'POST', URL, newEmployee({ employeeNo: first.employeeNo }));
    expect(problem(taken)).toMatchObject({
      code: 'EMPLOYEE_NO_TAKEN',
      errors: [{ path: 'employeeNo' }],
    });
    const otherCompany = await b.call(
      b.hr,
      'POST',
      URL,
      newEmployee({ employeeNo: first.employeeNo }),
    );
    expect(otherCompany.statusCode).toBe(201);

    const foreignDepartment = await department(b);
    for (const [payload, code, path] of [
      [{ departmentId: foreignDepartment.id }, 'DEPARTMENT_NOT_FOUND', 'departmentId'],
      [{ workLocationId: ZERO }, 'WORK_LOCATION_NOT_FOUND', 'workLocationId'],
      [{ managerEmployeeId: ZERO }, 'MANAGER_INVALID', 'managerEmployeeId'],
      [
        { employmentType: 'permanent', contractEndDate: '2026-12-31' },
        'CONTRACT_END_DATE_INVALID',
        'contractEndDate',
      ],
      [
        { employmentType: 'contract', contractEndDate: '2025-12-31' },
        'CONTRACT_END_DATE_INVALID',
        'contractEndDate',
      ],
    ] as const) {
      const response = await a.call(a.hr, 'POST', URL, newEmployee(payload));
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      expect(problem(response)).toMatchObject({ code, errors: [{ path }] });
    }
    const contract = await hire(a, { employmentType: 'contract', contractEndDate: '2026-12-31' });
    expect(contract.status).toBe('active');
  });
});

describe('managers', () => {
  it('refuses MANAGER_INVALID and MANAGER_CYCLE', async () => {
    const boss = await hire(a);
    const lead = await hire(a, { managerEmployeeId: boss.id });
    const member = await hire(a, { managerEmployeeId: lead.id });
    expect(member.manager).toMatchObject({ id: lead.id, fullName: lead.person.fullName });

    const self = await a.call(a.hr, 'PATCH', `${URL}/${lead.id}`, { managerEmployeeId: lead.id });
    expect(problem(self)).toMatchObject({
      code: 'MANAGER_INVALID',
      errors: [{ path: 'managerEmployeeId' }],
    });
    const foreign = await hire(b);
    const other = await a.call(a.hr, 'PATCH', `${URL}/${lead.id}`, {
      managerEmployeeId: foreign.id,
    });
    expect(problem(other).code).toBe('MANAGER_INVALID');
    for (const manager of [lead, member]) {
      const cycle = await a.call(a.hr, 'PATCH', `${URL}/${boss.id}`, {
        managerEmployeeId: manager.id,
      });
      expect(problem(cycle)).toMatchObject({
        code: 'MANAGER_CYCLE',
        errors: [{ path: 'managerEmployeeId' }],
      });
    }
    const moved = await a.call(a.hr, 'PATCH', `${URL}/${member.id}`, {
      managerEmployeeId: boss.id,
    });
    expect(moved.json<Employee>().managerEmployeeId).toBe(boss.id);
  });
});

describe('positions', () => {
  it('keeps one active primary position, concurrent ones and history', async () => {
    const [p1, p2, p3] = [await position(a), await position(a), await position(a)];
    const employee = await hire(a, {
      positions: [{ positionId: p1.id, isPrimary: true }],
    });
    expect(employee.positions).toEqual([
      expect.objectContaining({ positionId: p1.id, isPrimary: true, startDate: '2026-01-05' }),
    ]);
    const url = `${URL}/${employee.id}/positions`;
    const secondPrimary = await a.call(a.hr, 'POST', url, {
      positionId: p2.id,
      isPrimary: true,
      startDate: '2026-02-01',
    });
    expect(problem(secondPrimary).code).toBe('PRIMARY_POSITION_EXISTS');
    expect(
      (await a.call(a.hr, 'POST', url, { positionId: p2.id, startDate: '2026-02-01' })).statusCode,
    ).toBe(201);
    const held = await a.call(a.hr, 'POST', url, { positionId: p2.id, startDate: '2026-03-01' });
    expect(problem(held).code).toBe('POSITION_ALREADY_HELD');

    const primary = employee.positions[0];
    if (primary === undefined) {
      throw new Error('missing primary');
    }
    const endUrl = `${url}/${primary.id}/end`;
    const early = await a.call(a.hr, 'POST', endUrl, { endDate: '2025-12-31' });
    expect(problem(early)).toMatchObject({
      code: 'POSITION_END_DATE_INVALID',
      errors: [{ path: 'endDate' }],
    });
    expect((await a.call(a.hr, 'POST', endUrl, { endDate: today() })).statusCode).toBe(200);
    expect(problem(await a.call(a.hr, 'POST', endUrl, { endDate: today() })).code).toBe(
      'EMPLOYEE_POSITION_ALREADY_ENDED',
    );
    const promoted = await a.call(a.hr, 'POST', url, {
      positionId: p3.id,
      isPrimary: true,
      startDate: today(),
    });
    expect(promoted.statusCode).toBe(201);
    const positions = promoted.json<Employee>().positions;
    expect(positions.map((row) => [row.positionId, row.isPrimary, row.active])).toEqual([
      [p3.id, true, true],
      [p2.id, false, true],
      [p1.id, true, false],
    ]);
    expect(
      (await companyEntries(a, 'employee_position', primary.id)).map((entry) => entry.action),
    ).toEqual(['create', 'end']);
  });
});

describe('ending an employment', () => {
  it('needs a new manager for direct reports, then ends at once for today', async () => {
    const departmentRow = await department(a);
    const leaving = await hire(a, {
      departmentId: departmentRow.id,
      positions: [{ positionId: (await position(a)).id, isPrimary: true }],
    });
    const report = await hire(a, { managerEmployeeId: leaving.id });
    const successor = await hire(a);
    await a.call(a.admin, 'PATCH', `/api/v1/departments/${departmentRow.id}`, {
      headEmployeeId: leaving.id,
    });
    const leaver = await signInAs(leaving);
    expect(
      (await asSession(app, leaver.token, { method: 'GET', url: '/api/v1/me' }))
        .json<{ companies: { id: string; roles: string[] }[] }>()
        .companies.find((company) => company.id === a.companyId)?.roles,
    ).toEqual(['employee']);

    const url = `${URL}/${leaving.id}/end`;
    const blocked = await a.call(a.hr, 'POST', url, { endDate: today(), endReason: 'resigned' });
    expect(blocked.statusCode).toBe(409);
    expect(problem(blocked).code).toBe('EMPLOYEE_HAS_REPORTS');
    expect(blocked.json()).toMatchObject({ activeReports: 1 });
    const toReport = await a.call(a.hr, 'POST', url, {
      endDate: today(),
      endReason: 'resigned',
      reassignReportsTo: report.id,
    });
    expect(problem(toReport)).toMatchObject({
      code: 'MANAGER_CYCLE',
      errors: [{ path: 'reassignReportsTo' }],
    });
    const beforeJoin = await a.call(a.hr, 'POST', url, {
      endDate: '2025-01-01',
      endReason: 'resigned',
      reassignReportsTo: successor.id,
    });
    expect(problem(beforeJoin).code).toBe('EMPLOYEE_END_DATE_INVALID');

    const ended = await a.call(a.hr, 'POST', url, {
      endDate: today(),
      endReason: 'resigned',
      reassignReportsTo: successor.id,
    });
    expect(ended.statusCode, ended.body).toBe(200);
    expect(ended.json<Employee>()).toMatchObject({
      status: 'ended',
      endDate: today(),
      endReason: 'resigned',
      positions: [expect.objectContaining({ endDate: today(), active: false })],
    });
    const moved = await a.call(a.hr, 'GET', `${URL}/${report.id}`);
    expect(moved.json<Employee>().managerEmployeeId).toBe(successor.id);
    const departments = await a.call(a.hr, 'GET', '/api/v1/departments');
    expect(
      departments
        .json<{ data: { id: string; headEmployeeId: string | null }[] }>()
        .data.find((row) => row.id === departmentRow.id)?.headEmployeeId,
    ).toBeNull();
    expect((await companyEntries(a, 'employee', leaving.id)).map((entry) => entry.action)).toEqual([
      'create',
      'end',
    ]);

    // The person loses the company: not in /me, and its tenant endpoints answer 403.
    const me = await asSession(app, leaver.token, { method: 'GET', url: '/api/v1/me' });
    expect(me.json<{ companies: { id: string }[] }>().companies).toEqual([]);
    const own = await a.call(leaver, 'GET', '/api/v1/me/employment');
    expect(problem(own).code).toBe('TENANT_FORBIDDEN');
    expect(
      problem(await a.call(a.hr, 'PATCH', `${URL}/${leaving.id}`, { workArrangement: 'remote' }))
        .code,
    ).toBe('EMPLOYEE_ENDED');
  });

  it('keeps a future end pending until the daily job closes it', async () => {
    const employee = await hire(a);
    const tomorrow = dateIn(1);
    const pending = await a.call(a.hr, 'POST', `${URL}/${employee.id}/end`, {
      endDate: tomorrow,
      endReason: 'contract_ended',
    });
    expect(pending.json<Employee>()).toMatchObject({ status: 'active', endDate: tomorrow });

    const service = app.get(EmployeesService);
    expect(await asSystem(() => service.closeDue(a.companyId, new Date(Date.now() + DAY)))).toBe(0);
    expect(
      await asSystem(() => service.closeDue(a.companyId, new Date(Date.now() + 2 * DAY + 1000))),
    ).toBeGreaterThanOrEqual(1);
    const closed = await a.call(a.hr, 'GET', `${URL}/${employee.id}`);
    expect(closed.json<Employee>()).toMatchObject({ status: 'ended', endDate: tomorrow });
    const entries = await companyEntries(a, 'employee', employee.id);
    expect(entries.map((entry) => [entry.action, entry.actorType])).toEqual([
      ['create', 'user'],
      ['end', 'user'],
      ['close', 'system'],
    ]);
  });

  it('keeps a member with a company role, and rehires as a new record', async () => {
    const employee = await hire(a);
    const member = await signInAs(employee);
    await grantCompanyRole(testDb, a.companyId, employee.person.id, 'hr_admin');
    await a.call(a.hr, 'POST', `${URL}/${employee.id}/end`, {
      endDate: today(),
      endReason: 'other',
    });
    expect((await a.call(member, 'GET', URL)).statusCode).toBe(200);

    const rehired = await a.call(
      a.hr,
      'POST',
      URL,
      newEmployee({ email: employee.person.email, employeeNo: employee.employeeNo }),
    );
    expect(rehired.statusCode, rehired.body).toBe(201);
    expect(rehired.json<Employee>()).toMatchObject({ linkedExistingAccount: true });
    expect(rehired.json<Employee>().id).not.toBe(employee.id);
    const old = await a.call(a.hr, 'GET', `${URL}/${employee.id}`);
    expect(old.json<Employee>().status).toBe('ended');
  });
});

describe('person data', () => {
  it('lets HR edit only while the account never signed in and has no other employment', async () => {
    const employee = await hire(a, { fullName: 'Before Name' });
    const url = `${URL}/${employee.id}`;
    const renamed = await a.call(a.hr, 'PATCH', url, {
      fullName: 'After Name',
      phone: '+628111' + '2222',
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json<Employee>().person).toMatchObject({
      fullName: 'After Name',
      phone: '+6281112222',
    });
    expect(await companyEntries(a, 'user', employee.person.id)).toEqual([
      expect.objectContaining({ action: 'create' }),
      expect.objectContaining({
        action: 'update',
        changes: {
          fullName: { from: 'Before Name', to: 'After Name' },
          phone: { from: null, to: '+6281112222' },
        },
      }),
    ]);

    await signInAs(employee);
    const locked = await a.call(a.hr, 'PATCH', url, { fullName: 'Third Name' });
    expect(locked.statusCode).toBe(409);
    expect(problem(locked).code).toBe('PERSON_DATA_LOCKED');
    expect((await a.call(a.hr, 'GET', url)).json<Employee>().personDataEditable).toBe(false);
    // Unchanged values are not an edit.
    expect((await a.call(a.hr, 'PATCH', url, { fullName: 'After Name' })).statusCode).toBe(200);
    // A Group Super Admin always can.
    const bySuperAdmin = await a.call(superAdmin, 'PATCH', url, { fullName: 'Fixed Name' });
    expect(bySuperAdmin.json<Employee>().person.fullName).toBe('Fixed Name');
  });

  it('locks person data of someone employed by another company', async () => {
    const inB = await hire(b);
    const inA = await a.call(a.hr, 'POST', URL, newEmployee({ email: inB.person.email }));
    const id = inA.json<Employee>().id;
    const locked = await a.call(a.hr, 'PATCH', `${URL}/${id}`, { fullName: 'Changed' });
    expect(problem(locked).code).toBe('PERSON_DATA_LOCKED');
  });
});

describe('employees as members', () => {
  it('gives an employee the implicit employee role, read access and their own record', async () => {
    const employee = await hire(a);
    const me = await signInAs(employee);
    const meResponse = await asSession(app, me.token, { method: 'GET', url: '/api/v1/me' });
    expect(
      meResponse.json<{ companies: { id: string; roles: string[]; permissions: string[] }[] }>()
        .companies,
    ).toEqual([
      expect.objectContaining({
        id: a.companyId,
        roles: ['employee'],
        permissions: [...rolePermissions('employee')].sort(),
      }),
    ]);
    expect((await a.call(me, 'GET', '/api/v1/work-locations')).statusCode).toBe(200);
    expect((await a.call(me, 'GET', '/api/v1/company-settings')).statusCode).toBe(200);
    // PPL-03: the department tree, for the directory's department filter.
    expect((await a.call(me, 'GET', '/api/v1/departments')).statusCode).toBe(200);
    for (const [method, path] of [
      ['GET', URL],
      ['GET', `${URL}/${employee.id}`],
      ['PATCH', '/api/v1/company-settings'],
      ['POST', '/api/v1/work-locations'],
      ['POST', '/api/v1/departments'],
    ] as const) {
      const response = await a.call(me, method, path, method === 'GET' ? undefined : {});
      expect(response.statusCode, `${method} ${path}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    const own = await a.call(me, 'GET', '/api/v1/me/employment');
    expect(own.statusCode).toBe(200);
    expect(own.json<Employee>()).toMatchObject({ id: employee.id, personDataEditable: false });
    expect(problem(await b.call(me, 'GET', '/api/v1/me/employment')).code).toBe('TENANT_FORBIDDEN');
    // A Company Admin without an employee record gets 404.
    expect((await a.call(a.admin, 'GET', '/api/v1/me/employment')).statusCode).toBe(404);
    // Employees are members, so a Company Admin can give them a role (IAM-05).
    const assigned = await a.call(a.admin, 'POST', '/api/v1/role-assignments', {
      userId: employee.person.id,
      roleCode: 'hr_admin',
    });
    expect(assigned.statusCode).toBe(201);
  });

  it('lists a person employed by two companies in both, on /me', async () => {
    const inA = await hire(a);
    await b.call(b.hr, 'POST', URL, newEmployee({ email: inA.person.email }));
    const me = await signInAs(inA);
    const companies = (await asSession(app, me.token, { method: 'GET', url: '/api/v1/me' }))
      .json<{ companies: { id: string; roles: string[] }[] }>()
      .companies.map((company) => company.id)
      .sort();
    expect(companies).toEqual([a.companyId, b.companyId].sort());
  });
});

describe('structure in use (ORG-05, ORG-06)', () => {
  it('refuses to archive a department, position or job level that active employees use', async () => {
    const departmentRow = await department(a);
    const level = await create(a, '/api/v1/job-levels', {
      name: `Lvl ${uniqueSuffix(6)}`,
      rank: 3,
    });
    const positionRow = await create(a, '/api/v1/positions', {
      title: 'In use',
      code: `IU-${uniqueSuffix(6)}`.toUpperCase(),
      jobLevelId: level.id,
    });
    const employee = await hire(a, {
      departmentId: departmentRow.id,
      positions: [{ positionId: positionRow.id, isPrimary: true }],
    });
    const archive = (path: string) => a.call(a.admin, 'POST', `${path}/archive`);
    const busyDepartment = await archive(`/api/v1/departments/${departmentRow.id}`);
    expect(problem(busyDepartment).code).toBe('DEPARTMENT_IN_USE');
    expect(busyDepartment.json()).toMatchObject({ activeChildren: 0, activeEmployees: 1 });
    const busyPosition = await archive(`/api/v1/positions/${positionRow.id}`);
    expect(problem(busyPosition).code).toBe('POSITION_IN_USE');
    expect(busyPosition.json()).toMatchObject({ activeEmployees: 1 });
    const busyLevel = await archive(`/api/v1/job-levels/${level.id}`);
    expect(problem(busyLevel).code).toBe('JOB_LEVEL_IN_USE');

    await a.call(a.hr, 'POST', `${URL}/${employee.id}/end`, {
      endDate: today(),
      endReason: 'other',
    });
    for (const path of [
      `/api/v1/departments/${departmentRow.id}`,
      `/api/v1/positions/${positionRow.id}`,
      `/api/v1/job-levels/${level.id}`,
    ]) {
      expect((await archive(path)).statusCode, path).toBe(200);
    }
  });

  it('accepts only an active employee of the company as department head', async () => {
    const departmentRow = await department(a);
    const employee = await hire(a);
    const url = `/api/v1/departments/${departmentRow.id}`;
    const set = await a.call(a.admin, 'PATCH', url, { headEmployeeId: employee.id });
    expect(set.json()).toMatchObject({
      headEmployeeId: employee.id,
      head: { id: employee.id, employeeNo: employee.employeeNo, status: 'active' },
    });
    const foreign = await hire(b);
    for (const headEmployeeId of [foreign.id, ZERO]) {
      const response = await a.call(a.admin, 'PATCH', url, { headEmployeeId });
      expect(problem(response)).toMatchObject({
        code: 'DEPARTMENT_HEAD_INVALID',
        errors: [{ path: 'headEmployeeId' }],
      });
    }
    expect((await a.call(a.admin, 'PATCH', url, { headEmployeeId: null })).json()).toMatchObject({
      head: null,
    });
  });
});

describe('GET /api/v1/employees', () => {
  it('filters, searches and paginates by name', async () => {
    const fixture = await setUpCompany(app, testDb);
    const departmentRow = await department(fixture);
    const primary = await position(fixture);
    const tag = `Zq${uniqueSuffix(4)}`;
    const make = (name: string, payload: Record<string, unknown> = {}) =>
      hire(fixture, { fullName: `${tag} ${name}`, ...payload });
    await make('Citra', { departmentId: departmentRow.id, employmentType: 'contract' });
    await make('Agus', {
      departmentId: departmentRow.id,
      positions: [{ positionId: primary.id, isPrimary: true }],
    });
    const ended = await make('Budi');
    await fixture.call(fixture.hr, 'POST', `${URL}/${ended.id}/end`, {
      endDate: today(),
      endReason: 'retired',
    });

    const collect = async (query: string) => {
      const names: string[] = [];
      let cursor: string | null = null;
      do {
        const page: InjectResponse = await fixture.call(
          fixture.hr,
          'GET',
          `${URL}?limit=2&query=${tag}${query}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        const body = page.json<{
          data: { person: { fullName: string } }[];
          nextCursor: string | null;
        }>();
        names.push(...body.data.map((row) => row.person.fullName.replace(`${tag} `, '')));
        cursor = body.nextCursor;
      } while (cursor !== null);
      return names;
    };
    expect(await collect('')).toEqual(['Agus', 'Budi', 'Citra']);
    expect(await collect('&status=active')).toEqual(['Agus', 'Citra']);
    expect(await collect(`&departmentId=${departmentRow.id}`)).toEqual(['Agus', 'Citra']);
    expect(await collect('&employmentType=contract')).toEqual(['Citra']);
    const first = await fixture.call(fixture.hr, 'GET', `${URL}?query=${tag} Agus`);
    expect(first.json()).toMatchObject({
      data: [{ primaryPosition: { id: primary.id }, department: { id: departmentRow.id } }],
    });
  });
});

describe('GET /api/v1/employees?managerEmployeeId=', () => {
  it('lists only the direct reports of one employee', async () => {
    const fixture = await setUpCompany(app, testDb);
    const manager = await hire(fixture, { fullName: 'Manager Satu' });
    const report = await hire(fixture, { fullName: 'Report Satu', managerEmployeeId: manager.id });
    const second = await hire(fixture, { fullName: 'Report Dua', managerEmployeeId: manager.id });
    // A report of a report is not a direct report.
    await hire(fixture, { fullName: 'Report Tiga', managerEmployeeId: report.id });
    await hire(fixture, { fullName: 'Tanpa Manajer' });

    const response = await fixture.call(
      fixture.hr,
      'GET',
      `${URL}?managerEmployeeId=${manager.id}`,
    );
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json<{ data: { id: string }[] }>()
        .data.map((row) => row.id)
        .sort(),
    ).toEqual([report.id, second.id].sort());
    const none = await fixture.call(fixture.hr, 'GET', `${URL}?managerEmployeeId=${ZERO}`);
    expect(none.json()).toEqual({ data: [], nextCursor: null });
    const invalid = await fixture.call(fixture.hr, 'GET', `${URL}?managerEmployeeId=nope`);
    expect(invalid.statusCode).toBe(422);
  });
});

describe('POST /api/v1/employees/email-lookup', () => {
  const lookup = (fixture: CompanyFixture, who: Member, email: string) =>
    fixture.call(who, 'POST', `${URL}/email-lookup`, { email });

  it('tells new, existing and already active emails apart, with the name only', async () => {
    const fixture = await setUpCompany(app, testDb);
    const fresh = await lookup(fixture, fixture.hr, uniqueEmail('fresh'));
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toEqual({ status: 'new' });

    // Employed by another company: an account that would be linked; nothing about that company.
    const elsewhere = await hire(b, { fullName: 'Rina Elsewhere' });
    const existing = await lookup(fixture, fixture.hr, elsewhere.person.email.toUpperCase());
    expect(existing.json()).toEqual({ status: 'existing_account', fullName: 'Rina Elsewhere' });

    const here = await hire(fixture, { fullName: 'Dewi Here' });
    expect((await lookup(fixture, fixture.admin, here.person.email)).json()).toEqual({
      status: 'already_active',
      fullName: 'Dewi Here',
    });

    // An ended employment can be hired again: the account is linked.
    await fixture.call(fixture.hr, 'POST', `${URL}/${here.id}/end`, {
      endDate: today(),
      endReason: 'resigned',
    });
    expect((await lookup(fixture, fixture.hr, here.person.email)).json()).toEqual({
      status: 'existing_account',
      fullName: 'Dewi Here',
    });
  });

  it('needs people.employee.manage in the company and a valid email', async () => {
    const employee = await hire(a);
    const member = await signInAs(employee);
    expect(problem(await lookup(a, member, uniqueEmail())).code).toBe('FORBIDDEN');
    expect(problem(await lookup(a, a.outsider, uniqueEmail())).code).toBe('TENANT_FORBIDDEN');
    const invalid = await lookup(a, a.hr, 'not-an-email');
    expect(invalid.statusCode).toBe(422);
    expect(problem(invalid).code).toBe('VALIDATION_FAILED');
  });
});

describe('permissions and isolation over HTTP', () => {
  it('lets Company Admins and HR Admins manage employees, nobody else', async () => {
    const employee = await hire(a);
    for (const who of [a.admin, a.hr]) {
      expect((await a.call(who, 'GET', `${URL}/${employee.id}`)).statusCode).toBe(200);
    }
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
    for (const [method, path] of [
      ['GET', `${URL}/${employee.id}`],
      ['PATCH', `${URL}/${employee.id}`],
      ['POST', `${URL}/${employee.id}/end`],
      ['POST', `${URL}/${employee.id}/positions`],
    ] as const) {
      const response = await b.call(
        b.hr,
        method,
        path,
        method === 'GET'
          ? undefined
          : method === 'PATCH'
            ? { workArrangement: 'remote' }
            : path.endsWith('/end')
              ? { endDate: today(), endReason: 'other' }
              : { positionId: ZERO, startDate: today() },
      );
      expect(response.statusCode, `${method} ${path}`).toBe(404);
    }
  });
});

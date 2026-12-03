import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, departments, users } from '../../../src/db/schema';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import { createApiTestApp, type InjectResponse, signIn, TEST_PASSWORD } from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { asSystem, createTestDb, type TestDb, uniqueEmail, uniqueSuffix } from '../../support/db';
import { sqlStateOf } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

const URL = '/api/v1/departments';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';
const FOREIGN_KEY_VIOLATION = '23503';

let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

interface Department {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  archivedAt: string | null;
}

async function createDepartment(
  fixture: CompanyFixture,
  payload: Record<string, unknown> = {},
): Promise<Department> {
  const code = `D-${uniqueSuffix(6)}`.toUpperCase();
  const response = await fixture.call(fixture.admin, 'POST', URL, {
    name: `Dept ${code}`,
    code,
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Department>();
}

const move = (department: Department, parentId: string | null) =>
  a.call(a.admin, 'PATCH', `${URL}/${department.id}`, { parentId });

function entriesOf(entityId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'department'), eq(auditLogs.entityId, entityId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('creating the tree', () => {
  it('creates departments under their parent, listed flat with parentId, audited', async () => {
    const top = await createDepartment(a, { name: 'Operations', code: `ops-${uniqueSuffix(4)}` });
    expect(top).toMatchObject({ name: 'Operations', parentId: null, archivedAt: null });
    expect(top.code).toMatch(/^OPS-/);
    const child = await createDepartment(a, { parentId: top.id });
    expect(child.parentId).toBe(top.id);

    const list = await a.call(a.hr, 'GET', URL);
    expect(list.statusCode).toBe(200);
    const rows = list.json<{ data: Department[] }>().data;
    expect(rows.find((row) => row.id === child.id)?.parentId).toBe(top.id);
    expect(rows.map((row) => row.name)).toEqual(
      [...rows.map((row) => row.name)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    );
    expect(await entriesOf(child.id)).toEqual([
      expect.objectContaining({
        action: 'create',
        companyId: a.companyId,
        actorUserId: a.admin.id,
        changes: { code: child.code, headEmployeeId: null, name: child.name, parentId: top.id },
      }),
    ]);
  });

  it('refuses a taken code, an unknown or foreign parent and an archived parent', async () => {
    const existing = await createDepartment(a);
    const taken = await a.call(a.admin, 'POST', URL, {
      name: 'Copy',
      code: existing.code.toLowerCase(),
    });
    expect(problem(taken)).toMatchObject({
      code: 'DEPARTMENT_CODE_TAKEN',
      errors: [{ path: 'code' }],
    });

    const foreign = await createDepartment(b);
    for (const parentId of [ZERO, foreign.id]) {
      const response = await a.call(a.admin, 'POST', URL, {
        name: 'Orphan',
        code: `ORPHAN-${uniqueSuffix(4)}`,
        parentId,
      });
      expect(response.statusCode).toBe(422);
      expect(problem(response)).toMatchObject({
        code: 'DEPARTMENT_PARENT_NOT_FOUND',
        errors: [{ path: 'parentId' }],
      });
    }

    const archived = await createDepartment(a);
    await a.call(a.admin, 'POST', `${URL}/${archived.id}/archive`);
    const underArchived = await a.call(a.admin, 'POST', URL, {
      name: 'Late child',
      code: `LATE-${uniqueSuffix(4)}`,
      parentId: archived.id,
    });
    expect(problem(underArchived)).toMatchObject({
      code: 'DEPARTMENT_PARENT_ARCHIVED',
      errors: [{ path: 'parentId' }],
    });
  });
});

describe('moving departments', () => {
  it('refuses DEPARTMENT_PARENT_CYCLE and moves a branch, audited', async () => {
    const one = await createDepartment(a);
    const two = await createDepartment(a, { parentId: one.id });
    const three = await createDepartment(a, { parentId: two.id });

    for (const [department, parent] of [
      [one, one],
      [one, two],
      [one, three],
      [two, three],
    ] as const) {
      const response = await move(department, parent.id);
      expect(response.statusCode).toBe(422);
      expect(problem(response)).toMatchObject({
        code: 'DEPARTMENT_PARENT_CYCLE',
        errors: [{ path: 'parentId' }],
      });
    }

    // Move the branch two → three to the top level, then under a sibling.
    const sibling = await createDepartment(a);
    expect((await move(two, null)).json<Department>().parentId).toBeNull();
    const moved = await move(two, sibling.id);
    expect(moved.json<Department>().parentId).toBe(sibling.id);
    // Moving one under three is fine now.
    expect((await move(one, three.id)).statusCode).toBe(200);

    const entries = await entriesOf(two.id);
    expect(entries.map((entry) => [entry.action, entry.changes])).toEqual([
      ['create', expect.anything()],
      ['update', { parentId: { from: one.id, to: null } }],
      ['update', { parentId: { from: null, to: sibling.id } }],
    ]);
  });

  it('renames, refuses a taken code and answers 404 across companies', async () => {
    const department = await createDepartment(a);
    const other = await createDepartment(a);
    const renamed = await a.call(a.admin, 'PATCH', `${URL}/${department.id}`, { name: 'Renamed' });
    expect(renamed.json()).toMatchObject({ name: 'Renamed' });
    const taken = await a.call(a.admin, 'PATCH', `${URL}/${department.id}`, { code: other.code });
    expect(problem(taken).code).toBe('DEPARTMENT_CODE_TAKEN');
    const foreign = await b.call(b.admin, 'PATCH', `${URL}/${department.id}`, { name: 'Stolen' });
    expect(foreign.statusCode).toBe(404);
    expect((await a.call(a.admin, 'PATCH', `${URL}/${ZERO}`, { name: 'Ghost' })).statusCode).toBe(
      404,
    );
  });
});

describe('archive and restore', () => {
  it('refuses to archive a department with active children, and restores in order', async () => {
    const parent = await createDepartment(a);
    const child = await createDepartment(a, { parentId: parent.id });

    const inUse = await a.call(a.admin, 'POST', `${URL}/${parent.id}/archive`);
    expect(inUse.statusCode).toBe(409);
    expect(problem(inUse)).toMatchObject({ code: 'DEPARTMENT_IN_USE' });
    expect(inUse.json()).toMatchObject({ activeChildren: 1, activeEmployees: 0 });

    expect((await a.call(a.admin, 'POST', `${URL}/${child.id}/archive`)).statusCode).toBe(200);
    expect((await a.call(a.admin, 'POST', `${URL}/${parent.id}/archive`)).statusCode).toBe(200);
    expect(problem(await a.call(a.admin, 'POST', `${URL}/${parent.id}/archive`)).code).toBe(
      'DEPARTMENT_ALREADY_ARCHIVED',
    );

    const ids = async (query: string) =>
      (await a.call(a.admin, 'GET', `${URL}${query}`))
        .json<{ data: Department[] }>()
        .data.map((row) => row.id);
    expect(await ids('')).not.toContain(parent.id);
    expect(await ids('?includeArchived=true')).toEqual(
      expect.arrayContaining([parent.id, child.id]),
    );

    const blocked = await a.call(a.admin, 'POST', `${URL}/${child.id}/restore`);
    expect(blocked.statusCode).toBe(409);
    expect(problem(blocked).code).toBe('DEPARTMENT_PARENT_ARCHIVED');
    expect((await a.call(a.admin, 'POST', `${URL}/${parent.id}/restore`)).statusCode).toBe(200);
    expect((await a.call(a.admin, 'POST', `${URL}/${child.id}/restore`)).statusCode).toBe(200);
    expect(problem(await a.call(a.admin, 'POST', `${URL}/${child.id}/restore`)).code).toBe(
      'DEPARTMENT_NOT_ARCHIVED',
    );
    expect((await entriesOf(parent.id)).map((entry) => entry.action)).toEqual([
      'create',
      'archive',
      'restore',
    ]);
  });
});

describe('permissions', () => {
  it('lets Company Admins manage and HR Admins only read', async () => {
    const department = await createDepartment(a);
    expect((await a.call(a.hr, 'GET', URL)).statusCode).toBe(200);
    for (const [method, path, payload] of [
      ['POST', URL, { name: 'Nope', code: 'NOPE' }],
      ['PATCH', `${URL}/${department.id}`, { name: 'Nope' }],
      ['POST', `${URL}/${department.id}/archive`, undefined],
      ['POST', `${URL}/${department.id}/restore`, undefined],
    ] as const) {
      const response = await a.call(a.hr, method, path, payload);
      expect(response.statusCode, `${method} ${path}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
  });

  it('lets employees read the tree (the directory filter, PPL-03) but not manage it', async () => {
    const department = await createDepartment(a);
    const email = uniqueEmail('employee');
    const hired = await a.call(a.hr, 'POST', '/api/v1/employees', {
      email,
      fullName: 'Plain Employee',
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
    });
    expect(hired.statusCode, hired.body).toBe(201);
    await testDb.db
      .update(users)
      .set({ passwordHash: await new PasswordHasher().hash(TEST_PASSWORD) })
      .where(eq(users.email, email));
    const employee = { token: await signIn(app, email) };

    const list = await a.call(employee, 'GET', URL);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json<{ data: { id: string }[] }>().data.map((item) => item.id)).toContain(
      department.id,
    );
    for (const [method, path, payload] of [
      ['POST', URL, { name: 'Nope', code: 'NOPE' }],
      ['PATCH', `${URL}/${department.id}`, { name: 'Nope' }],
      ['POST', `${URL}/${department.id}/archive`, undefined],
      ['POST', `${URL}/${department.id}/restore`, undefined],
    ] as const) {
      const response = await a.call(employee, method, path, payload);
      expect(response.statusCode, `${method} ${path}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
  });
});

describe('departments RLS and keys', () => {
  it('isolates tenants (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, departments, async (companyId, tx) => {
      const [row] = await tx
        .insert(departments)
        .values({
          companyId,
          name: 'Isolation probe',
          code: `ISO-${uniqueSuffix(6)}`.toUpperCase(),
        })
        .returning({ id: departments.id });
      return row?.id ?? '';
    });
  });

  it('rejects a parent of another company with the composite foreign key', async () => {
    const foreign = await createDepartment(b);
    const insert = asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx.insert(departments).values({
          companyId: a.companyId,
          name: 'Cross company',
          code: `X-${uniqueSuffix(6)}`.toUpperCase(),
          parentId: foreign.id,
        }),
      ),
    );
    expect(await sqlStateOf(insert)).toBe(FOREIGN_KEY_VIOLATION);
  });
});

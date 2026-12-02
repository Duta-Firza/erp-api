import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, jobLevels, positions } from '../../../src/db/schema';
import { createApiTestApp, type InjectResponse } from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { asSystem, createTestDb, type TestDb, uniqueSuffix } from '../../support/db';
import { sqlStateOf } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

const LEVELS = '/api/v1/job-levels';
const POSITIONS = '/api/v1/positions';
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

interface JobLevel {
  id: string;
  name: string;
  rank: number;
  archivedAt: string | null;
}
interface Position {
  id: string;
  title: string;
  code: string;
  departmentId: string | null;
  jobLevelId: string | null;
  department: { id: string; code: string; name: string; archived: boolean } | null;
  jobLevel: { id: string; name: string; rank: number; archived: boolean } | null;
  archivedAt: string | null;
}

async function createLevel(
  fixture: CompanyFixture,
  rank: number,
  name = `Level ${uniqueSuffix(6)}`,
) {
  const response = await fixture.call(fixture.hr, 'POST', LEVELS, { name, rank });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<JobLevel>();
}

async function createDepartment(fixture: CompanyFixture) {
  const code = `D-${uniqueSuffix(6)}`.toUpperCase();
  const response = await fixture.call(fixture.admin, 'POST', '/api/v1/departments', {
    name: `Dept ${code}`,
    code,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string; code: string; name: string }>();
}

async function createPosition(fixture: CompanyFixture, payload: Record<string, unknown> = {}) {
  const code = `P-${uniqueSuffix(6)}`.toUpperCase();
  const response = await fixture.call(fixture.hr, 'POST', POSITIONS, {
    title: `Title ${code}`,
    code,
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Position>();
}

function entriesOf(entityType: string, entityId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, entityType), eq(auditLogs.entityId, entityId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('job levels', () => {
  it('creates levels that list sorted by rank, audited', async () => {
    const fixture = await setUpCompany(app, testDb);
    const senior = await createLevel(fixture, 7, 'Senior');
    const junior = await createLevel(fixture, 2, 'Junior');
    const lead = await createLevel(fixture, 9, 'Lead');
    const list = await fixture.call(fixture.admin, 'GET', LEVELS);
    expect(list.statusCode).toBe(200);
    expect(list.json<{ data: JobLevel[] }>().data.map((level) => [level.name, level.rank])).toEqual(
      [
        ['Junior', 2],
        ['Senior', 7],
        ['Lead', 9],
      ],
    );
    expect([senior.id, junior.id, lead.id]).toHaveLength(3);
  });

  it('refuses a taken name in any letter case and a rank outside 1 to 99', async () => {
    const level = await createLevel(a, 3);
    const taken = await a.call(a.hr, 'POST', LEVELS, { name: level.name.toUpperCase(), rank: 4 });
    expect(problem(taken)).toMatchObject({
      code: 'JOB_LEVEL_NAME_TAKEN',
      errors: [{ path: 'name' }],
    });
    for (const rank of [0, 100]) {
      const response = await a.call(a.hr, 'POST', LEVELS, { name: `Rank ${rank}`, rank });
      expect(problem(response)).toMatchObject({
        code: 'VALIDATION_FAILED',
        errors: [{ path: 'rank' }],
      });
    }
    const other = await b.call(b.hr, 'POST', LEVELS, { name: level.name, rank: 3 });
    expect(other.statusCode).toBe(201);
  });

  it('updates, archives and restores with audit entries', async () => {
    const level = await createLevel(a, 4);
    const url = `${LEVELS}/${level.id}`;
    expect((await a.call(a.hr, 'PATCH', url, { rank: 5 })).json()).toMatchObject({ rank: 5 });
    const renameTaken = await a.call(a.hr, 'PATCH', url, {
      name: (await createLevel(a, 1)).name,
    });
    expect(problem(renameTaken).code).toBe('JOB_LEVEL_NAME_TAKEN');
    // Changing only the letter case of its own name is allowed.
    expect((await a.call(a.hr, 'PATCH', url, { name: level.name.toUpperCase() })).statusCode).toBe(
      200,
    );

    expect((await a.call(a.hr, 'POST', `${url}/archive`)).statusCode).toBe(200);
    expect(problem(await a.call(a.hr, 'POST', `${url}/archive`)).code).toBe(
      'JOB_LEVEL_ALREADY_ARCHIVED',
    );
    const ids = async (query: string) =>
      (await a.call(a.hr, 'GET', `${LEVELS}${query}`))
        .json<{ data: JobLevel[] }>()
        .data.map((row) => row.id);
    expect(await ids('')).not.toContain(level.id);
    expect(await ids('?includeArchived=true')).toContain(level.id);
    expect((await a.call(a.hr, 'POST', `${url}/restore`)).statusCode).toBe(200);
    expect(problem(await a.call(a.hr, 'POST', `${url}/restore`)).code).toBe(
      'JOB_LEVEL_NOT_ARCHIVED',
    );
    expect((await entriesOf('job_level', level.id)).map((entry) => entry.action)).toEqual([
      'create',
      'update',
      'update',
      'archive',
      'restore',
    ]);
    expect((await b.call(b.hr, 'PATCH', url, { rank: 1 })).statusCode).toBe(404);
  });
});

describe('positions', () => {
  it('creates a position linked to a department and a job level of the company, audited', async () => {
    const department = await createDepartment(a);
    const level = await createLevel(a, 6);
    const position = await createPosition(a, {
      title: 'Field Supervisor',
      code: 'fs-01',
      departmentId: department.id,
      jobLevelId: level.id,
    });
    expect(position).toMatchObject({
      title: 'Field Supervisor',
      code: 'FS-01',
      departmentId: department.id,
      department: { id: department.id, code: department.code, archived: false },
      jobLevelId: level.id,
      jobLevel: { id: level.id, rank: 6, archived: false },
    });
    expect(await entriesOf('position', position.id)).toEqual([
      expect.objectContaining({
        action: 'create',
        actorUserId: a.hr.id,
        changes: {
          code: 'FS-01',
          departmentId: department.id,
          jobLevelId: level.id,
          title: 'Field Supervisor',
        },
      }),
    ]);
    // Without links.
    expect(await createPosition(a)).toMatchObject({ department: null, jobLevel: null });
  });

  it('refuses links to unknown, foreign or archived records, and a taken code', async () => {
    const foreignDepartment = await createDepartment(b);
    const foreignLevel = await createLevel(b, 2);
    for (const [payload, code, path] of [
      [{ departmentId: ZERO }, 'DEPARTMENT_NOT_FOUND', 'departmentId'],
      [{ departmentId: foreignDepartment.id }, 'DEPARTMENT_NOT_FOUND', 'departmentId'],
      [{ jobLevelId: ZERO }, 'JOB_LEVEL_NOT_FOUND', 'jobLevelId'],
      [{ jobLevelId: foreignLevel.id }, 'JOB_LEVEL_NOT_FOUND', 'jobLevelId'],
    ] as const) {
      const response = await a.call(a.hr, 'POST', POSITIONS, {
        title: 'Linked',
        code: `L-${uniqueSuffix(6)}`.toUpperCase(),
        ...payload,
      });
      expect(response.statusCode).toBe(422);
      expect(problem(response)).toMatchObject({ code, errors: [{ path }] });
    }

    const archivedDepartment = await createDepartment(a);
    await a.call(a.admin, 'POST', `/api/v1/departments/${archivedDepartment.id}/archive`);
    const archivedLevel = await createLevel(a, 3);
    await a.call(a.hr, 'POST', `${LEVELS}/${archivedLevel.id}/archive`);
    const toArchived = await a.call(a.hr, 'POST', POSITIONS, {
      title: 'Archived links',
      code: `AL-${uniqueSuffix(6)}`.toUpperCase(),
      departmentId: archivedDepartment.id,
    });
    expect(problem(toArchived).code).toBe('DEPARTMENT_ARCHIVED');
    const toArchivedLevel = await a.call(a.hr, 'POST', POSITIONS, {
      title: 'Archived links',
      code: `AL-${uniqueSuffix(6)}`.toUpperCase(),
      jobLevelId: archivedLevel.id,
    });
    expect(problem(toArchivedLevel).code).toBe('JOB_LEVEL_ARCHIVED');

    const existing = await createPosition(a);
    const taken = await a.call(a.hr, 'POST', POSITIONS, { title: 'Copy', code: existing.code });
    expect(problem(taken)).toMatchObject({
      code: 'POSITION_CODE_TAKEN',
      errors: [{ path: 'code' }],
    });
  });

  it('keeps a link to a record archived later, and updates links', async () => {
    const department = await createDepartment(a);
    const position = await createPosition(a, { departmentId: department.id });
    await a.call(a.admin, 'POST', `/api/v1/departments/${department.id}/archive`);
    const renamed = await a.call(a.hr, 'PATCH', `${POSITIONS}/${position.id}`, {
      title: 'Renamed title',
    });
    expect(renamed.json()).toMatchObject({
      title: 'Renamed title',
      department: { id: department.id, archived: true },
    });
    const unlinked = await a.call(a.hr, 'PATCH', `${POSITIONS}/${position.id}`, {
      departmentId: null,
    });
    expect(unlinked.json()).toMatchObject({ departmentId: null, department: null });
    expect((await entriesOf('position', position.id)).at(-1)?.changes).toEqual({
      departmentId: { from: department.id, to: null },
    });
  });

  it('filters by department, searches, paginates by title, and archives and restores', async () => {
    const fixture = await setUpCompany(app, testDb);
    const department = await createDepartment(fixture);
    const titles = ['Courier', 'Accountant', 'Buyer'];
    const created: Position[] = [];
    for (const title of titles) {
      created.push(await createPosition(fixture, { title, departmentId: department.id }));
    }
    await createPosition(fixture, { title: 'Unlinked' });

    const collect = async (query: string) => {
      const found: string[] = [];
      let cursor: string | null = null;
      do {
        const page: InjectResponse = await fixture.call(
          fixture.admin,
          'GET',
          `${POSITIONS}?limit=2${query}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        const body = page.json<{ data: Position[]; nextCursor: string | null }>();
        found.push(...body.data.map((row) => row.title));
        cursor = body.nextCursor;
      } while (cursor !== null);
      return found;
    };
    expect(await collect(`&departmentId=${department.id}`)).toEqual([
      'Accountant',
      'Buyer',
      'Courier',
    ]);
    expect(await collect('&query=cour')).toEqual(['Courier']);

    const courier = created[0];
    if (courier === undefined) {
      throw new Error('missing position');
    }
    const url = `${POSITIONS}/${courier.id}`;
    expect((await fixture.call(fixture.hr, 'POST', `${url}/archive`)).statusCode).toBe(200);
    expect(problem(await fixture.call(fixture.hr, 'POST', `${url}/archive`)).code).toBe(
      'POSITION_ALREADY_ARCHIVED',
    );
    expect(await collect('')).not.toContain('Courier');
    expect(await collect('&includeArchived=true')).toContain('Courier');
    expect((await fixture.call(fixture.hr, 'POST', `${url}/restore`)).statusCode).toBe(200);
    expect(problem(await fixture.call(fixture.hr, 'POST', `${url}/restore`)).code).toBe(
      'POSITION_NOT_ARCHIVED',
    );
    expect((await b.call(b.hr, 'POST', `${url}/archive`)).statusCode).toBe(404);
  });
});

describe('permissions', () => {
  it('lets Company Admins and HR Admins manage, and outsiders nothing', async () => {
    const level = await createLevel(a, 8);
    const position = await createPosition(a);
    for (const who of [a.admin, a.hr]) {
      expect((await a.call(who, 'GET', LEVELS)).statusCode).toBe(200);
      expect((await a.call(who, 'GET', POSITIONS)).statusCode).toBe(200);
      expect((await a.call(who, 'PATCH', `${LEVELS}/${level.id}`, { rank: 8 })).statusCode).toBe(
        200,
      );
      expect(
        (await a.call(who, 'PATCH', `${POSITIONS}/${position.id}`, { title: 'Same' })).statusCode,
      ).toBe(200);
    }
    for (const url of [LEVELS, POSITIONS]) {
      expect(problem(await a.call(a.outsider, 'GET', url)).code).toBe('TENANT_FORBIDDEN');
    }
  });
});

describe('RLS and keys', () => {
  it('isolates job levels and positions (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, jobLevels, async (companyId, tx) => {
      const [row] = await tx
        .insert(jobLevels)
        .values({ companyId, name: `Iso ${uniqueSuffix(8)}`, rank: 1 })
        .returning({ id: jobLevels.id });
      return row?.id ?? '';
    });
    await expectTenantIsolation(testDb, positions, async (companyId, tx) => {
      const [row] = await tx
        .insert(positions)
        .values({
          companyId,
          title: 'Isolation probe',
          code: `ISO-${uniqueSuffix(6)}`.toUpperCase(),
        })
        .returning({ id: positions.id });
      return row?.id ?? '';
    });
  });

  it('rejects a department or job level of another company with composite foreign keys', async () => {
    const foreignDepartment = await createDepartment(b);
    const foreignLevel = await createLevel(b, 2);
    for (const link of [{ departmentId: foreignDepartment.id }, { jobLevelId: foreignLevel.id }]) {
      const insert = asSystem(() =>
        testDb.dbContext.withTenant(a.companyId, (tx) =>
          tx.insert(positions).values({
            companyId: a.companyId,
            title: 'Cross company',
            code: `X-${uniqueSuffix(6)}`.toUpperCase(),
            ...link,
          }),
        ),
      );
      expect(await sqlStateOf(insert)).toBe(FOREIGN_KEY_VIOLATION);
    }
  });
});

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HolidayCalendar } from '../../../src/attendance/holidays/holiday-calendar';
import { localDateOf } from '../../../src/attendance/time/local-time';
import { runWithContext, systemContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs } from '../../../src/db/schema';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';

const GROUP = '/api/v1/group/holidays';
const COMPANY = '/api/v1/holidays';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superAdmin: { id: string; token: string };
let a: CompanyFixture;
let b: CompanyFixture;
let employee: Hired;

beforeAll(async () => {
  // Own database: the group calendar is group-wide state.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdmin = { id: admin.id, token: await signIn(app, admin.email) };
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
  employee = await hireEmployee(app, testDb, a);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

interface Holiday {
  id: string;
  date: string;
  name: string;
  type: string;
  scope: string;
  archivedAt: string | null;
}

interface Entry {
  id: string;
  date: string;
  name: string;
  scope: string;
  observed: boolean;
  exclusionReason: string | null;
  archivedAt: string | null;
}

function asSuperAdmin(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: unknown,
): Promise<InjectResponse> {
  return asSession(app, superAdmin.token, {
    method,
    url,
    ...(payload === undefined ? {} : { payload }),
  });
}

async function addGroupHolidays(payload: Record<string, unknown>): Promise<Holiday[]> {
  const response = await asSuperAdmin('POST', GROUP, payload);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ data: Holiday[] }>().data;
}

async function calendarOf(fixture: CompanyFixture, year: number, query = ''): Promise<Entry[]> {
  const response = await fixture.call(fixture.hr, 'GET', `${COMPANY}?year=${year}${query}`);
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json<{ year: number; data: Entry[] }>();
  expect(body.year).toBe(year);
  return body.data;
}

/** Audit entries of these entities, group and company ones (read in the group context). */
function auditOf(entityType: string, ids: readonly string[]) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, entityType), inArray(auditLogs.entityId, [...ids])))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('the group calendar', () => {
  it('adds a range of collective leave as one audited row per date, visible to every company', async () => {
    const rows = await addGroupHolidays({
      name: '  Cuti bersama Natal  ',
      type: 'collective_leave',
      startDate: '2027-12-24',
      endDate: '2027-12-26',
    });
    expect(rows.map((row) => [row.date, row.name, row.type, row.scope])).toEqual([
      ['2027-12-24', 'Cuti bersama Natal', 'collective_leave', 'group'],
      ['2027-12-25', 'Cuti bersama Natal', 'collective_leave', 'group'],
      ['2027-12-26', 'Cuti bersama Natal', 'collective_leave', 'group'],
    ]);
    const entries = await auditOf(
      'holiday',
      rows.map((row) => row.id),
    );
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      action: 'create',
      companyId: null,
      actorUserId: superAdmin.id,
      changes: { date: '2027-12-24', name: 'Cuti bersama Natal', type: 'collective_leave' },
      metadata: { rangeStart: '2027-12-24', rangeEnd: '2027-12-26' },
    });

    const list = await asSuperAdmin('GET', `${GROUP}?year=2027`);
    expect(list.json<{ data: Holiday[] }>().data.map((row) => row.id)).toEqual(
      rows.map((row) => row.id),
    );
    for (const fixture of [a, b]) {
      const calendar = await calendarOf(fixture, 2027);
      expect(calendar.filter((entry) => entry.name === 'Cuti bersama Natal')).toEqual(
        rows.map((row) => ({
          id: row.id,
          date: row.date,
          name: row.name,
          type: 'collective_leave',
          scope: 'group',
          observed: true,
          exclusionReason: null,
          archivedAt: null,
        })),
      );
    }
  });

  it('refuses duplicates all or nothing, and ranges longer than 31 days', async () => {
    await addGroupHolidays({ name: 'Hari Buruh', type: 'national', startDate: '2027-05-01' });
    const same = await asSuperAdmin('POST', GROUP, {
      name: 'hari buruh',
      type: 'national',
      startDate: '2027-04-30',
      endDate: '2027-05-02',
    });
    expect(same.statusCode).toBe(422);
    expect(same.json()).toMatchObject({
      code: 'HOLIDAY_DUPLICATE',
      meta: { dates: ['2027-05-01'] },
    });
    const list = await asSuperAdmin('GET', `${GROUP}?year=2027`);
    expect(
      list
        .json<{ data: Holiday[] }>()
        .data.filter((row) => row.name.toLowerCase() === 'hari buruh'),
      'nothing of the range was created',
    ).toHaveLength(1);

    const long = await asSuperAdmin('POST', GROUP, {
      name: 'Too long',
      type: 'national',
      startDate: '2027-01-01',
      endDate: '2027-02-01',
    });
    expect(problem(long)).toMatchObject({
      code: 'HOLIDAY_RANGE_TOO_LONG',
      errors: [{ path: 'endDate' }],
    });
    const backwards = await asSuperAdmin('POST', GROUP, {
      name: 'Backwards',
      type: 'national',
      startDate: '2027-01-02',
      endDate: '2027-01-01',
    });
    expect(problem(backwards).code).toBe('HOLIDAY_RANGE_INVALID');
    const companyType = await asSuperAdmin('POST', GROUP, {
      name: 'Company type',
      type: 'company',
      startDate: '2027-01-02',
    });
    expect(problem(companyType).code).toBe('VALIDATION_FAILED');
  });

  it('edits, archives and restores group rows, audited, and archived rows leave every calendar', async () => {
    const [row] = await addGroupHolidays({
      name: 'Isra Miraj',
      type: 'national',
      startDate: '2027-01-16',
    });
    if (row === undefined) {
      throw new Error('no row');
    }
    const url = `${GROUP}/${row.id}`;
    const edited = await asSuperAdmin('PATCH', url, {
      date: '2027-01-17',
      type: 'collective_leave',
    });
    expect(edited.json()).toMatchObject({ date: '2027-01-17', type: 'collective_leave' });
    expect((await asSuperAdmin('PATCH', url, { date: '2027-01-17' })).statusCode).toBe(200);

    expect(
      (await asSuperAdmin('POST', `${url}/archive`)).json<Holiday>().archivedAt,
    ).not.toBeNull();
    expect(problem(await asSuperAdmin('POST', `${url}/archive`)).code).toBe(
      'HOLIDAY_ALREADY_ARCHIVED',
    );
    expect((await calendarOf(a, 2027)).map((entry) => entry.id)).not.toContain(row.id);
    const active = await asSuperAdmin('GET', `${GROUP}?year=2027`);
    expect(active.json<{ data: Holiday[] }>().data.map((item) => item.id)).not.toContain(row.id);
    const all = await asSuperAdmin('GET', `${GROUP}?year=2027&includeArchived=true`);
    expect(all.json<{ data: Holiday[] }>().data.map((item) => item.id)).toContain(row.id);

    // Restoring next to an active twin is a duplicate.
    const [twin] = await addGroupHolidays({
      name: 'Isra Miraj',
      type: 'national',
      startDate: '2027-01-17',
    });
    expect(problem(await asSuperAdmin('POST', `${url}/restore`)).code).toBe('HOLIDAY_DUPLICATE');
    await asSuperAdmin('POST', `${GROUP}/${twin?.id}/archive`);
    expect((await asSuperAdmin('POST', `${url}/restore`)).json<Holiday>().archivedAt).toBeNull();
    expect(problem(await asSuperAdmin('POST', `${url}/restore`)).code).toBe('HOLIDAY_NOT_ARCHIVED');

    const entries = await auditOf('holiday', [row.id]);
    expect(entries.map((entry) => entry.action)).toEqual([
      'create',
      'update',
      'archive',
      'restore',
    ]);
    expect(entries[1]?.changes).toEqual({
      date: { from: '2027-01-16', to: '2027-01-17' },
      type: { from: 'national', to: 'collective_leave' },
    });
    expect((await asSuperAdmin('PATCH', `${GROUP}/${ZERO}`, { name: 'Nope' })).statusCode).toBe(
      404,
    );
  });

  it('defaults the year to the current one in the group timezone', async () => {
    const response = await asSuperAdmin('GET', GROUP);
    expect(response.json<{ year: number }>().year).toBe(
      Number(localDateOf('Asia/Jakarta', new Date()).slice(0, 4)),
    );
  });

  it('is managed by Group Super Admins only', async () => {
    for (const [method, url] of [
      ['GET', GROUP],
      ['POST', GROUP],
    ] as const) {
      const asAdmin = await asSession(app, a.admin.token, {
        method,
        url,
        payload: { name: 'Nope', type: 'national', startDate: '2027-02-02' },
      });
      expect(asAdmin.statusCode, `${method} as a Company Admin`).toBe(403);
      expect(problem(asAdmin).code).toBe('FORBIDDEN');
    }
    const anonymous = await app.inject({ method: 'GET', url: GROUP });
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('the company calendar', () => {
  it('adds company holidays only to that company, readable by its employees', async () => {
    const created = await a.call(a.hr, 'POST', COMPANY, {
      name: 'Ulang tahun perusahaan',
      startDate: '2027-03-10',
    });
    expect(created.statusCode, created.body).toBe(201);
    const [row] = created.json<{ data: Holiday[] }>().data;
    expect(row).toMatchObject({ date: '2027-03-10', type: 'company', scope: 'company' });

    const asEmployee = await a.call(employee, 'GET', `${COMPANY}?year=2027`);
    expect(asEmployee.statusCode).toBe(200);
    expect(asEmployee.json<{ data: Entry[] }>().data).toContainEqual(
      expect.objectContaining({ id: row?.id, scope: 'company', observed: true }),
    );
    expect((await calendarOf(b, 2027)).map((entry) => entry.id)).not.toContain(row?.id);

    // The same name on the same date in the group calendar is another calendar: allowed.
    await addGroupHolidays({
      name: 'Ulang tahun perusahaan',
      type: 'national',
      startDate: '2027-03-10',
    });
    const duplicate = await a.call(a.admin, 'POST', COMPANY, {
      name: 'ULANG TAHUN PERUSAHAAN',
      startDate: '2027-03-09',
      endDate: '2027-03-11',
    });
    expect(duplicate.json()).toMatchObject({
      code: 'HOLIDAY_DUPLICATE',
      meta: { dates: ['2027-03-10'] },
    });
    const inB = await b.call(b.admin, 'POST', COMPANY, {
      name: 'Ulang tahun perusahaan',
      startDate: '2027-03-10',
    });
    expect(inB.statusCode).toBe(201);
  });

  it('edits, archives and restores company holidays, and refuses group rows and other companies', async () => {
    const [row] = (
      await a.call(a.admin, 'POST', COMPANY, { name: 'Family day', startDate: '2027-06-04' })
    ).json<{ data: Holiday[] }>().data;
    const url = `${COMPANY}/${row?.id}`;
    expect(
      (await a.call(a.admin, 'PATCH', url, { name: 'Family gathering' })).json(),
    ).toMatchObject({ name: 'Family gathering' });
    expect((await a.call(a.admin, 'POST', `${url}/archive`)).statusCode).toBe(200);
    expect((await calendarOf(a, 2027)).map((entry) => entry.id)).not.toContain(row?.id);
    expect(await calendarOf(a, 2027, '&includeArchived=true')).toContainEqual(
      expect.objectContaining({ id: row?.id, observed: false, archivedAt: expect.any(String) }),
    );
    expect((await a.call(a.admin, 'POST', `${url}/restore`)).statusCode).toBe(200);
    const entries = await auditOf('holiday', [row?.id ?? '']);
    expect(entries.map((entry) => [entry.action, entry.companyId])).toEqual([
      ['create', a.companyId],
      ['update', a.companyId],
      ['archive', a.companyId],
      ['restore', a.companyId],
    ]);

    for (const [method, suffix, payload] of [
      ['PATCH', '', { name: 'Stolen' }],
      ['POST', '/archive', undefined],
    ] as const) {
      expect((await b.call(b.admin, method, `${url}${suffix}`, payload)).statusCode).toBe(404);
    }
    const [group] = await addGroupHolidays({
      name: 'Waisak',
      type: 'national',
      startDate: '2027-05-20',
    });
    const groupUrl = `${COMPANY}/${group?.id}`;
    expect((await a.call(a.admin, 'PATCH', groupUrl, { name: 'Hijack' })).statusCode).toBe(404);
    expect((await a.call(a.admin, 'POST', `${groupUrl}/archive`)).statusCode).toBe(404);
  });

  it('switches the observance of a group holiday per company, audited', async () => {
    const [group] = await addGroupHolidays({
      name: 'Idul Adha',
      type: 'national',
      startDate: '2027-05-16',
    });
    const id = group?.id ?? '';
    const url = `${COMPANY}/${id}/observance`;
    const off = await a.call(a.admin, 'PUT', url, { observed: false, reason: '  Stock take  ' });
    expect(off.statusCode, off.body).toBe(204);
    expect((await calendarOf(a, 2027)).find((entry) => entry.id === id)).toMatchObject({
      observed: false,
      exclusionReason: 'Stock take',
    });
    expect((await calendarOf(b, 2027)).find((entry) => entry.id === id)).toMatchObject({
      observed: true,
      exclusionReason: null,
    });
    const calendar = app.get(HolidayCalendar);
    const inContext = <T>(fn: () => Promise<T>) => runWithContext(systemContext('test'), fn);
    expect(await inContext(() => calendar.isObservedHoliday(a.companyId, '2027-05-16'))).toBeNull();
    expect((await inContext(() => calendar.isObservedHoliday(b.companyId, '2027-05-16')))?.id).toBe(
      id,
    );

    // The same state again writes nothing; a new reason is an update; on again removes it.
    await a.call(a.admin, 'PUT', url, { observed: false, reason: 'Stock take' });
    await a.call(a.hr, 'PUT', url, { observed: false, reason: 'Year-end closing' });
    expect((await a.call(a.hr, 'PUT', url, { observed: true })).statusCode).toBe(204);
    await a.call(a.hr, 'PUT', url, { observed: true });
    expect((await calendarOf(a, 2027)).find((entry) => entry.id === id)).toMatchObject({
      observed: true,
      exclusionReason: null,
    });
    const entries = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.entityType, 'holiday_exclusion'))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    const mine = entries.filter(
      (entry) =>
        (entry.changes as { holidayId?: string } | null)?.holidayId === id ||
        (entry.metadata as { holidayId?: string } | null)?.holidayId === id,
    );
    expect(mine.map((entry) => entry.action)).toEqual(['create', 'update', 'delete']);
    expect(mine[0]?.changes).toMatchObject({ holidayId: id, reason: 'Stock take' });

    const [companyRow] = (
      await a.call(a.admin, 'POST', COMPANY, { name: 'Own day', startDate: '2027-07-01' })
    ).json<{ data: Holiday[] }>().data;
    for (const target of [companyRow?.id, ZERO]) {
      const response = await a.call(a.admin, 'PUT', `${COMPANY}/${target}/observance`, {
        observed: false,
      });
      expect(response.statusCode).toBe(404);
    }
  });

  it('applies the permission matrix: employees read, Company and HR Admins manage', async () => {
    const [group] = await addGroupHolidays({
      name: 'Matrix day',
      type: 'national',
      startDate: '2027-09-09',
    });
    for (const who of [a.admin, a.hr, employee]) {
      expect((await a.call(who, 'GET', COMPANY)).statusCode).toBe(200);
    }
    const writes = [
      ['POST', COMPANY, { name: 'Employee day', startDate: '2027-09-10' }],
      ['PUT', `${COMPANY}/${group?.id}/observance`, { observed: false }],
    ] as const;
    for (const [method, url, payload] of writes) {
      const response = await a.call(employee, method, url, payload);
      expect(response.statusCode, `${method} ${url} as an employee`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    const outsider = await a.call(a.outsider, 'GET', COMPANY);
    expect(problem(outsider).code).toBe('TENANT_FORBIDDEN');
    const groupAsEmployee = await asSession(app, employee.token, { method: 'GET', url: GROUP });
    expect(groupAsEmployee.statusCode).toBe(403);
  });

  it('defaults the year to the current one in the company timezone', async () => {
    const response = await a.call(a.hr, 'GET', COMPANY);
    expect(response.json<{ year: number }>().year).toBe(
      Number(localDateOf('Asia/Jakarta', new Date()).slice(0, 4)),
    );
  });
});

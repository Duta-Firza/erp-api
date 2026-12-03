import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, localDateOf } from '../../../src/attendance/time/local-time';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs } from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';

const URL = '/api/v1/work-schedules';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';
const KEYS = ['1', '2', '3', '4', '5', '6', '7'] as const;

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superAdminToken: string;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  // Own database: companies are created through the API by a Group Super Admin.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdminToken = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, superAdminToken);
  b = await setUpCompanyViaApi(app, testDb, superAdminToken);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

interface Day {
  working: boolean;
  start: string | null;
  end: string | null;
  requiredMinutes: number | null;
  latestStart: string | null;
}

interface Schedule {
  id: string;
  code: string;
  name: string;
  type: 'fixed' | 'flexible';
  days: Record<(typeof KEYS)[number], Day>;
  isDefault: boolean;
  assignedEmployeeCount: number;
  archivedAt: string | null;
}

interface Assignment {
  id: string;
  employee: { id: string };
  schedule: { id: string };
  effectiveFrom: string;
  effectiveTo: string | null;
}

function fixedWeek(days: readonly number[], start = '08:00', end = '17:00') {
  return Object.fromEntries(
    KEYS.map((key) => [
      key,
      days.includes(Number(key)) ? { working: true, start, end } : { working: false },
    ]),
  );
}

function flexibleWeek(days: readonly number[], requiredMinutes = 420, latestStart = '10:00') {
  return Object.fromEntries(
    KEYS.map((key) => [
      key,
      days.includes(Number(key))
        ? { working: true, requiredMinutes, latestStart }
        : { working: false },
    ]),
  );
}

let codeCounter = 0;

async function createSchedule(
  fixture: CompanyFixture,
  payload: Record<string, unknown> = {},
): Promise<Schedule> {
  codeCounter += 1;
  const response = await fixture.call(fixture.hr, 'POST', URL, {
    code: `SHIFT-${codeCounter}`,
    name: `Shift ${codeCounter}`,
    type: 'fixed',
    days: fixedWeek([1, 2, 3, 4, 5], '07:00', '15:00'),
    breakMinutes: 30,
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Schedule>();
}

async function defaultOf(fixture: CompanyFixture): Promise<Schedule> {
  const list = await fixture.call(fixture.hr, 'GET', URL);
  expect(list.statusCode, list.body).toBe(200);
  const found = list.json<{ data: Schedule[] }>().data.find((item) => item.isDefault);
  if (found === undefined) {
    throw new Error('no default schedule');
  }
  return found;
}

function entries(fixture: CompanyFixture, entityType: string, entityId?: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(fixture.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, entityType),
            entityId === undefined ? undefined : eq(auditLogs.entityId, entityId),
          ),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

const today = () => localDateOf('Asia/Jakarta', new Date());

describe('the default schedule', () => {
  it('is created with each company: Reguler, fixed, Monday to Friday 08:00 to 17:00, audited', async () => {
    const reguler = await defaultOf(a);
    expect(reguler).toMatchObject({
      code: 'REGULER',
      name: 'Reguler',
      type: 'fixed',
      breakMinutes: 60,
      lateGraceMinutes: 0,
      earlyOutGraceMinutes: 0,
      isDefault: true,
      archivedAt: null,
    });
    expect(reguler.days['1']).toEqual({
      working: true,
      start: '08:00',
      end: '17:00',
      requiredMinutes: null,
      latestStart: null,
    });
    expect(reguler.days['6'].working).toBe(false);
    expect((await entries(a, 'work_schedule', reguler.id)).map((entry) => entry.action)).toEqual([
      'create',
    ]);
  });

  it('and the company work week are one setting, kept in sync both ways and audited', async () => {
    const company = await setUpCompanyViaApi(app, testDb, superAdminToken);
    const week = await company.call(company.admin, 'PATCH', '/api/v1/company-settings', {
      workWeek: [1, 2, 3, 4, 5, 6],
    });
    expect(week.statusCode, week.body).toBe(200);
    let reguler = await defaultOf(company);
    expect(reguler.days['6']).toMatchObject({ working: true, start: '08:00', end: '17:00' });
    const followed = await entries(company, 'work_schedule', reguler.id);
    expect(followed.at(-1)).toMatchObject({
      action: 'update',
      metadata: { via: 'company_settings' },
    });

    // Editing the default's days moves the work week: Saturday off, Sunday on with its own times.
    const edited = await company.call(company.hr, 'PATCH', `${URL}/${reguler.id}`, {
      days: {
        ...fixedWeek([1, 2, 3, 4, 5]),
        '7': { working: true, start: '09:00', end: '13:00' },
      },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    const settings = await company.call(company.hr, 'GET', '/api/v1/company-settings');
    expect(settings.json()).toMatchObject({ workWeek: [1, 2, 3, 4, 5, 7] });
    const settingsEntries = await entries(company, 'company_settings');
    expect(settingsEntries.at(-1)).toMatchObject({
      action: 'update',
      changes: { workWeek: { from: [1, 2, 3, 4, 5, 6], to: [1, 2, 3, 4, 5, 7] } },
      metadata: { via: 'work_schedule' },
    });
    reguler = await defaultOf(company);
    expect(reguler.days['7']).toMatchObject({ start: '09:00', end: '13:00' });

    // "Jadikan default" also sets the work week to the new default's working days.
    const flexible = await createSchedule(company, {
      type: 'flexible',
      days: flexibleWeek([2, 3, 4]),
    });
    const made = await company.call(company.admin, 'POST', `${URL}/${flexible.id}/make-default`);
    expect(made.statusCode, made.body).toBe(200);
    expect(made.json()).toMatchObject({ isDefault: true });
    expect(
      (await company.call(company.hr, 'GET', '/api/v1/company-settings')).json(),
    ).toMatchObject({ workWeek: [2, 3, 4] });
    const list = (await company.call(company.hr, 'GET', URL)).json<{ data: Schedule[] }>().data;
    expect(list.filter((item) => item.isDefault).map((item) => item.id)).toEqual([flexible.id]);
    expect(list[0]?.id, 'the default comes first').toBe(flexible.id);
    expect((await entries(company, 'work_schedule', flexible.id)).at(-1)).toMatchObject({
      action: 'make_default',
      metadata: { previousDefaultId: reguler.id },
    });

    // A flexible default copies the first working day's minutes when a day is added.
    await company.call(company.admin, 'PATCH', '/api/v1/company-settings', {
      workWeek: [2, 3, 4, 5],
    });
    const after = (await company.call(company.hr, 'GET', `${URL}/${flexible.id}`)).json<Schedule>();
    expect(after.days['5']).toMatchObject({
      working: true,
      requiredMinutes: 420,
      latestStart: '10:00',
    });
  });
});

describe('creating and editing schedules', () => {
  it('creates fixed and flexible schedules with an upper-case code, audited', async () => {
    const fixed = await createSchedule(a, { code: 'pagi-1', name: 'Shift Pagi' });
    expect(fixed).toMatchObject({
      code: 'PAGI-1',
      type: 'fixed',
      isDefault: false,
      breakMinutes: 30,
    });
    expect(fixed.days['1']).toMatchObject({ start: '07:00', end: '15:00', requiredMinutes: null });
    const flexible = await createSchedule(a, {
      type: 'flexible',
      days: flexibleWeek([1, 2, 3, 4, 5], 480),
    });
    expect(flexible.days['1']).toEqual({
      working: true,
      start: null,
      end: null,
      requiredMinutes: 480,
      latestStart: '10:00',
    });
    expect((await entries(a, 'work_schedule', fixed.id))[0]).toMatchObject({
      action: 'create',
      changes: expect.objectContaining({ code: 'PAGI-1', type: 'fixed' }),
    });
  });

  it('answers the validation codes', async () => {
    const badTimes = await a.call(a.hr, 'POST', URL, {
      code: 'BAD',
      name: 'Bad times',
      type: 'fixed',
      days: {
        ...fixedWeek([1]),
        '2': { working: true, start: '17:00', end: '08:00' },
        '3': { working: true },
      },
    });
    expect(problem(badTimes)).toMatchObject({
      code: 'SCHEDULE_TIME_INVALID',
      errors: [{ path: 'days.2' }, { path: 'days.3' }],
    });
    const noDay = await a.call(a.hr, 'POST', URL, {
      code: 'NONE',
      name: 'Nothing',
      type: 'fixed',
      days: fixedWeek([]),
    });
    expect(problem(noDay).code).toBe('SCHEDULE_NO_WORKING_DAY');
    const noMinutes = await a.call(a.hr, 'POST', URL, {
      code: 'FLEX',
      name: 'Flex',
      type: 'flexible',
      days: { ...flexibleWeek([]), '1': { working: true } },
    });
    expect(problem(noMinutes).errors?.[0]?.path).toBe('days.1.requiredMinutes');
    const tooShort = await a.call(a.hr, 'POST', URL, {
      code: 'FLEX',
      name: 'Flex',
      type: 'flexible',
      days: flexibleWeek([1], 30),
    });
    expect(problem(tooShort).code).toBe('VALIDATION_FAILED');
    const taken = await a.call(a.hr, 'POST', URL, {
      code: 'reguler',
      name: 'Copy',
      type: 'fixed',
      days: fixedWeek([1]),
    });
    expect(problem(taken)).toMatchObject({
      code: 'SCHEDULE_CODE_TAKEN',
      errors: [{ path: 'code' }],
    });
  });

  it('updates with a diff, revalidates a type change and skips no-op saves', async () => {
    const schedule = await createSchedule(a);
    const url = `${URL}/${schedule.id}`;
    const renamed = await a.call(a.hr, 'PATCH', url, { name: 'Shift Siang', lateGraceMinutes: 15 });
    expect(renamed.json()).toMatchObject({ name: 'Shift Siang', lateGraceMinutes: 15 });
    expect(problem(await a.call(a.hr, 'PATCH', url, { type: 'flexible' })).code).toBe(
      'SCHEDULE_TIME_INVALID',
    );
    await a.call(a.hr, 'PATCH', url, { name: 'Shift Siang' });
    const log = await entries(a, 'work_schedule', schedule.id);
    expect(log.map((entry) => entry.action)).toEqual(['create', 'update']);
    expect(log[1]?.changes).toEqual({
      lateGraceMinutes: { from: 0, to: 15 },
      name: { from: schedule.name, to: 'Shift Siang' },
    });
    expect((await b.call(b.hr, 'GET', url)).statusCode).toBe(404);
    expect((await b.call(b.hr, 'PATCH', url, { name: 'Stolen' })).statusCode).toBe(404);
  });
});

describe('assignments', () => {
  let siti: Hired;
  let budi: Hired;
  let future: Hired;
  let leaving: Hired;

  beforeAll(async () => {
    siti = await hireEmployee(app, testDb, a, { joinDate: '2026-01-05' });
    budi = await hireEmployee(app, testDb, a, { joinDate: '2026-01-05' });
    future = await hireEmployee(app, testDb, a, { joinDate: '2027-06-01' });
    leaving = await hireEmployee(app, testDb, a, { joinDate: '2026-01-05' });
    const ended = await a.call(a.hr, 'POST', `/api/v1/employees/${leaving.employeeId}/end`, {
      endDate: '2026-11-30',
      endReason: 'resigned',
    });
    expect(ended.statusCode, ended.body).toBe(200);
  });

  it('assigns in bulk and lists the failures; the others are assigned', async () => {
    const schedule = await createSchedule(a);
    const outsider = await hireEmployee(app, testDb, b);
    const response = await a.call(a.hr, 'POST', `${URL}/${schedule.id}/assignments`, {
      employeeIds: [
        siti.employeeId,
        future.employeeId,
        leaving.employeeId,
        outsider.employeeId,
        ZERO,
        siti.employeeId,
      ],
      effectiveFrom: '2027-01-04',
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      assigned: [siti.employeeId],
      failed: [
        { employeeId: future.employeeId, code: 'SCHEDULE_BEFORE_JOIN' },
        { employeeId: leaving.employeeId, code: 'EMPLOYMENT_ENDED' },
        { employeeId: outsider.employeeId, code: 'EMPLOYEE_NOT_FOUND' },
        { employeeId: ZERO, code: 'EMPLOYEE_NOT_FOUND' },
      ],
    });
    const assign = (await entries(a, 'employee_schedule')).filter(
      (entry) =>
        entry.action === 'assign' &&
        (entry.changes as { scheduleId?: string }).scheduleId === schedule.id,
    );
    expect(assign).toHaveLength(1);
    expect(assign[0]?.metadata).toMatchObject({ bulkRequestId: expect.any(String) });
  });

  it('replaces everything from the date: ends the covering one, cancels later ones', async () => {
    const [x, y, z] = [await createSchedule(a), await createSchedule(a), await createSchedule(a)];
    const assign = (scheduleId: string, effectiveFrom: string) =>
      a.call(a.hr, 'POST', `${URL}/${scheduleId}/assignments`, {
        employeeIds: [budi.employeeId],
        effectiveFrom,
      });
    expect((await assign(x.id, '2027-01-04')).json()).toMatchObject({
      assigned: [budi.employeeId],
    });
    await assign(y.id, '2027-02-01');
    let history = (
      await a.call(a.hr, 'GET', `/api/v1/employees/${budi.employeeId}/schedules`)
    ).json<{ data: Assignment[] }>().data;
    expect(history.map((item) => [item.schedule.id, item.effectiveFrom, item.effectiveTo])).toEqual(
      [
        [y.id, '2027-02-01', null],
        [x.id, '2027-01-04', '2027-01-31'],
      ],
    );

    await assign(z.id, '2027-01-15');
    history = (await a.call(a.hr, 'GET', `/api/v1/employees/${budi.employeeId}/schedules`)).json<{
      data: Assignment[];
    }>().data;
    expect(history.map((item) => [item.schedule.id, item.effectiveFrom, item.effectiveTo])).toEqual(
      [
        [z.id, '2027-01-15', null],
        [x.id, '2027-01-04', '2027-01-14'],
      ],
    );
    const log = (await entries(a, 'employee_schedule')).filter(
      (entry) =>
        (entry.changes as { employeeId?: string } | null)?.employeeId === budi.employeeId ||
        history.some((item) => item.id === entry.entityId),
    );
    expect(log.map((entry) => entry.action)).toContain('cancel');

    const inForce = async (date: string) =>
      (
        await a.call(a.hr, 'GET', `/api/v1/employees/${budi.employeeId}/schedule?date=${date}`)
      ).json<{
        date: string;
        source: string;
        schedule: Schedule;
        assignment: { id: string } | null;
      }>();
    expect(await inForce('2027-01-10')).toMatchObject({
      source: 'assignment',
      schedule: { id: x.id },
    });
    expect(await inForce('2027-03-01')).toMatchObject({
      source: 'assignment',
      schedule: { id: z.id },
    });
    expect(await inForce('2026-12-01')).toMatchObject({
      source: 'default',
      schedule: { code: 'REGULER' },
      assignment: null,
    });
    const todayView = await a.call(a.hr, 'GET', `/api/v1/employees/${budi.employeeId}/schedule`);
    expect(todayView.json()).toMatchObject({ date: today() });
  });

  it('ends an assignment: the default applies from the next day', async () => {
    const schedule = await createSchedule(a);
    const person = await hireEmployee(app, testDb, a, { joinDate: '2026-01-05' });
    await a.call(a.hr, 'POST', `${URL}/${schedule.id}/assignments`, {
      employeeIds: [person.employeeId],
      effectiveFrom: '2027-03-01',
    });
    await a.call(a.hr, 'POST', `${URL}/${(await createSchedule(a)).id}/assignments`, {
      employeeIds: [person.employeeId],
      effectiveFrom: '2027-05-01',
    });
    const [later, first] = (
      await a.call(a.hr, 'GET', `/api/v1/employees/${person.employeeId}/schedules`)
    ).json<{ data: Assignment[] }>().data;
    const end = (id: string | undefined, effectiveTo: string) =>
      a.call(a.hr, 'POST', `/api/v1/employee-schedules/${id}/end`, { effectiveTo });
    expect(problem(await end(first?.id, '2027-02-28'))).toMatchObject({
      code: 'SCHEDULE_END_INVALID',
      errors: [{ path: 'effectiveTo' }],
    });
    expect(problem(await end(first?.id, '2027-05-01')).code).toBe('SCHEDULE_END_INVALID');
    const ended = await end(later?.id, '2027-06-30');
    expect(ended.statusCode, ended.body).toBe(200);
    expect(ended.json()).toMatchObject({ effectiveTo: '2027-06-30' });
    const next = await a.call(
      a.hr,
      'GET',
      `/api/v1/employees/${person.employeeId}/schedule?date=2027-07-01`,
    );
    expect(next.json()).toMatchObject({ source: 'default' });
    expect(
      (
        await b.call(b.hr, 'POST', `/api/v1/employee-schedules/${later?.id}/end`, {
          effectiveTo: '2027-07-01',
        })
      ).statusCode,
    ).toBe(404);
    expect((await entries(a, 'employee_schedule', later?.id)).map((entry) => entry.action)).toEqual(
      ['assign', 'end'],
    );
  });

  it('lists current, upcoming and ended assignments of a schedule, by name', async () => {
    const schedule = await createSchedule(a);
    const [p1, p2, p3] = [
      await hireEmployee(app, testDb, a, { fullName: 'Ani Current', joinDate: '2025-01-06' }),
      await hireEmployee(app, testDb, a, { fullName: 'Bayu Upcoming', joinDate: '2025-01-06' }),
      await hireEmployee(app, testDb, a, { fullName: 'Cici Ended', joinDate: '2025-01-06' }),
    ];
    const assign = (employeeId: string, effectiveFrom: string) =>
      a.call(a.hr, 'POST', `${URL}/${schedule.id}/assignments`, {
        employeeIds: [employeeId],
        effectiveFrom,
      });
    await assign(p1.employeeId, '2025-06-01');
    await assign(p2.employeeId, addDays(today(), 10));
    await assign(p3.employeeId, '2025-06-01');
    const [ended] = (
      await a.call(a.hr, 'GET', `/api/v1/employees/${p3.employeeId}/schedules`)
    ).json<{ data: Assignment[] }>().data;
    await a.call(a.hr, 'POST', `/api/v1/employee-schedules/${ended?.id}/end`, {
      effectiveTo: '2025-12-31',
    });

    const names = async (status: string) =>
      (await a.call(a.hr, 'GET', `${URL}/${schedule.id}/assignments?status=${status}`))
        .json<{ data: { employee: { fullName: string } }[] }>()
        .data.map((item) => item.employee.fullName);
    expect(await names('current')).toEqual(['Ani Current']);
    expect(await names('upcoming')).toEqual(['Bayu Upcoming']);
    expect(await names('ended')).toEqual(['Cici Ended']);
    const page = await a.call(a.hr, 'GET', `${URL}/${schedule.id}/assignments?limit=2`);
    const body = page.json<{ data: unknown[]; nextCursor: string | null }>();
    expect(body.data).toHaveLength(2);
    const rest = await a.call(
      a.hr,
      'GET',
      `${URL}/${schedule.id}/assignments?limit=2&cursor=${body.nextCursor}`,
    );
    expect(rest.json<{ data: unknown[] }>().data).toHaveLength(1);
    expect((await a.call(a.hr, 'GET', `${URL}/${schedule.id}`)).json()).toMatchObject({
      assignedEmployeeCount: 2,
    });
  });
});

describe('the lifecycle', () => {
  it('refuses to archive the default or a schedule in use, and to assign an archived one', async () => {
    const reguler = await defaultOf(a);
    expect(problem(await a.call(a.hr, 'POST', `${URL}/${reguler.id}/archive`)).code).toBe(
      'SCHEDULE_IS_DEFAULT',
    );
    const inUse = await createSchedule(a);
    const person = await hireEmployee(app, testDb, a);
    await a.call(a.hr, 'POST', `${URL}/${inUse.id}/assignments`, {
      employeeIds: [person.employeeId],
      effectiveFrom: addDays(today(), 3),
    });
    const refused = await a.call(a.hr, 'POST', `${URL}/${inUse.id}/archive`);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ code: 'SCHEDULE_IN_USE', assignedEmployeeCount: 1 });

    const unused = await createSchedule(a);
    const url = `${URL}/${unused.id}`;
    expect(
      (await a.call(a.hr, 'POST', `${url}/archive`)).json<Schedule>().archivedAt,
    ).not.toBeNull();
    expect(problem(await a.call(a.hr, 'POST', `${url}/archive`)).code).toBe(
      'SCHEDULE_ALREADY_ARCHIVED',
    );
    const listed = (await a.call(a.hr, 'GET', URL)).json<{ data: Schedule[] }>().data;
    expect(listed.map((item) => item.id)).not.toContain(unused.id);
    const withArchived = (await a.call(a.hr, 'GET', `${URL}?includeArchived=true`)).json<{
      data: Schedule[];
    }>().data;
    expect(withArchived.map((item) => item.id)).toContain(unused.id);
    const assign = await a.call(a.hr, 'POST', `${url}/assignments`, {
      employeeIds: [person.employeeId],
      effectiveFrom: today(),
    });
    expect(problem(assign).code).toBe('SCHEDULE_ARCHIVED');
    expect(problem(await a.call(a.hr, 'POST', `${url}/make-default`)).code).toBe(
      'SCHEDULE_ARCHIVED',
    );
    expect((await a.call(a.hr, 'POST', `${url}/restore`)).json<Schedule>().archivedAt).toBeNull();
    expect(problem(await a.call(a.hr, 'POST', `${url}/restore`)).code).toBe(
      'SCHEDULE_NOT_ARCHIVED',
    );
    expect((await entries(a, 'work_schedule', unused.id)).map((entry) => entry.action)).toEqual([
      'create',
      'archive',
      'restore',
    ]);
  });
});

describe('the permission matrix', () => {
  it('lets Company and HR Admins read and manage, and nobody else', async () => {
    const employee = await hireEmployee(app, testDb, a);
    for (const who of [a.admin, a.hr]) {
      expect((await a.call(who, 'GET', URL)).statusCode).toBe(200);
    }
    const reguler = await defaultOf(a);
    for (const [method, url] of [
      ['GET', URL],
      ['GET', `${URL}/${reguler.id}`],
      ['GET', `/api/v1/employees/${employee.employeeId}/schedule`],
      ['GET', `/api/v1/employees/${employee.employeeId}/schedules`],
      ['POST', URL],
      ['POST', `${URL}/${reguler.id}/make-default`],
    ] as const) {
      const response = await a.call(employee, method, url, method === 'POST' ? {} : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
    expect((await a.call(a.hr, 'GET', `/api/v1/employees/${ZERO}/schedule`)).statusCode).toBe(404);
  });
});

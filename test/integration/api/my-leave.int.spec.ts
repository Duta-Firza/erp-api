import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, isoWeekdayOf, localDateOf } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import { leaveRequests, leaveSettings, leaveTypes } from '../../../src/db/schema';
import { LeaveBalancesService } from '../../../src/leave/balances/leave-balances.service';
import {
  LeaveLedgerService,
  type NewLedgerEntry,
} from '../../../src/leave/ledger/leave-ledger.service';
import { LeaveRequestViews } from '../../../src/leave/requests/leave-request-views';
import { LeaveRequestsService } from '../../../src/leave/requests/leave-requests.service';
import { EmployeeReader } from '../../../src/people/employees/employee-reader';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb, userContext } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;
const today = localDateOf('Asia/Jakarta', new Date());

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

function mondayFrom(date: string): string {
  let value = date;
  while (isoWeekdayOf(value) !== 1) {
    value = addDays(value, 1);
  }
  return value;
}

/**
 * The Monday of the week under test: at least ten days ahead (the annual notice is three), with
 * the following four weeks in the same calendar year, so every leave below sits in one leave year.
 */
function weekUnderTest(): string {
  const first = mondayFrom(addDays(today, 10));
  return first.slice(0, 4) === addDays(first, 25).slice(0, 4)
    ? first
    : mondayFrom(`${Number(first.slice(0, 4)) + 1}-01-05`);
}

const A = weekUnderTest();
const Y = Number(A.slice(0, 4));
const year = { start: `${Y}-01-01`, end: `${Y}-12-31` };
const RANGE = `from=${A}&to=${addDays(A, 6)}`;

interface World {
  readonly company: CompanyFixture;
  readonly other: CompanyFixture;
  readonly andi: Hired;
  readonly budi: Hired;
  readonly siti: Hired;
  readonly cici: Hired;
  readonly dewi: Hired;
  readonly annual: string;
  readonly sick: string;
  readonly opsId: string;
  readonly ids: { a: string; b: string; c: string; sick: string; siti: string; cici: string };
}

let w: World;

async function typeId(company: CompanyFixture, code: string): Promise<string> {
  const [row] = await asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, (tx) =>
      tx
        .select({ id: leaveTypes.id })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.companyId, company.companyId), eq(leaveTypes.code, code))),
    ),
  );
  return row?.id ?? '';
}

function inTenant<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
  return asSystem(() => app.get(DbContext).withTenant(companyId, fn));
}

async function seed(
  companyId: string,
  person: Hired,
  leaveTypeId: string,
  entries: Omit<NewLedgerEntry, 'employeeId' | 'leaveTypeId' | 'period' | 'key'>[],
) {
  await inTenant(companyId, () =>
    app.get(LeaveLedgerService).append(
      companyId,
      entries.map((entry) => ({
        ...entry,
        employeeId: person.employeeId,
        leaveTypeId,
        period: year,
        key: `test:${randomUUID()}`,
      })),
    ),
  );
}

/** Submits a request as `who`; with `approver`, approves its single step. */
async function request(
  company: CompanyFixture,
  who: Hired,
  body: Record<string, unknown>,
  approver?: Hired,
): Promise<string> {
  const created = await company.call(
    who,
    'POST',
    '/api/v1/leave-requests',
    { reason: 'Keperluan keluarga', ...body },
    { 'idempotency-key': randomUUID() },
  );
  expect(created.statusCode, created.body).toBe(201);
  const detail = created.json<{ id: string; approval: { id: string } }>();
  if (approver !== undefined) {
    const approved = await company.call(
      approver,
      'POST',
      `/api/v1/approvals/${detail.approval.id}/approve`,
      { step: 1 },
    );
    expect(approved.statusCode, approved.body).toBe(200);
  }
  return detail.id;
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superToken = await signIn(app, admin.email);

  const company = await setUpCompanyViaApi(app, testDb, superToken);
  const other = await setUpCompanyViaApi(app, testDb, superToken);
  await asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, (tx) =>
      tx
        .update(leaveSettings)
        .set({ leaveStartDate: '2024-01-01' })
        .where(eq(leaveSettings.companyId, company.companyId)),
    ),
  );
  const opsId = (
    await company.call(company.admin, 'POST', '/api/v1/departments', {
      name: 'Operasional',
      code: 'OPS',
    })
  ).json<{ id: string }>().id;
  const hire = (fullName: string, payload: Record<string, unknown> = {}) =>
    hireEmployee(app, testDb, company, { fullName, joinDate: '2024-01-08', ...payload });
  const andi = await hire('Andi Pratama');
  const budi = await hire('Budi Santoso', { managerEmployeeId: andi.employeeId });
  const siti = await hire('Siti Rahma', { managerEmployeeId: andi.employeeId });
  const cici = await hire('Cici Lestari', { managerEmployeeId: budi.employeeId });
  const dewi = await hire('Dewi Anggraini', { departmentId: opsId });
  const annual = await typeId(company, 'ANNUAL');
  const sick = await typeId(company, 'SICK');

  // Budi's leave year: 12 granted, 8 carried until A + 15, an adjustment and an expiry.
  await seed(company.companyId, budi, annual, [
    { entryType: 'grant', days: 12, effectiveDate: year.start },
    { entryType: 'carry_over', days: 8, effectiveDate: year.start, expiresOn: addDays(A, 15) },
    {
      entryType: 'adjustment',
      days: 1,
      effectiveDate: year.start,
      reasonCode: 'correction',
      note: 'Koreksi saldo awal',
    },
    { entryType: 'expiry', days: -0.5, effectiveDate: year.start },
  ]);
  await seed(company.companyId, siti, annual, [
    { entryType: 'grant', days: 12, effectiveDate: year.start },
  ]);
  const a = await request(
    company,
    budi,
    { leaveTypeId: annual, startDate: A, endDate: addDays(A, 1) },
    andi,
  );
  const b = await request(
    company,
    budi,
    { leaveTypeId: annual, startDate: addDays(A, 7), endDate: addDays(A, 9) },
    andi,
  );
  const c = await request(company, budi, {
    leaveTypeId: annual,
    startDate: addDays(A, 14),
    endDate: addDays(A, 14),
  });
  const sickId = await request(
    company,
    budi,
    { leaveTypeId: sick, startDate: addDays(A, 21), endDate: addDays(A, 21) },
    andi,
  );
  const sitiId = await request(company, siti, {
    leaveTypeId: annual,
    startDate: A,
    endDate: A,
    halfDayPart: 'first_half',
  });
  const ciciId = await request(company, cici, { leaveTypeId: sick, startDate: A, endDate: A });
  // Dewi's sick day, recorded by HR (origin hr, approved without an approval).
  await inTenant(company.companyId, async () => {
    const [employee] = await app
      .get(EmployeeReader)
      .rowsByIds(company.companyId, [dewi.employeeId]);
    if (employee === undefined) {
      throw new Error('Dewi is missing');
    }
    await app.get(LeaveRequestsService).submit(
      company.companyId,
      randomUUID(),
      {
        leaveTypeId: sick,
        startDate: addDays(A, 1),
        endDate: addDays(A, 1),
        halfDayPart: null,
        reason: 'Sakit demam',
      },
      { employee, hrNote: 'Dicatat oleh HR' },
    );
  });
  const holiday = await company.call(company.admin, 'POST', '/api/v1/holidays', {
    name: 'Libur perusahaan',
    startDate: addDays(A, 4),
  });
  expect(holiday.statusCode, holiday.body).toBe(201);
  w = {
    company,
    other,
    andi,
    budi,
    siti,
    cici,
    dewi,
    annual,
    sick,
    opsId,
    ids: { a, b, c, sick: sickId, siti: sitiId, cici: ciciId },
  };
}, 180_000);

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

interface Balance {
  leaveType: { id: string; code: string };
  period: { start: string; end: string };
  [key: string]: unknown;
}

async function balancesAt(person: Hired, at: string, periodDate?: string) {
  return inTenant(w.company.companyId, async () => {
    const [employee] = await app
      .get(EmployeeReader)
      .rowsByIds(w.company.companyId, [person.employeeId]);
    if (employee === undefined) {
      throw new Error('no such employee');
    }
    return app.get(LeaveBalancesService).ofEmployee(w.company.companyId, employee, {
      today: at,
      ...(periodDate === undefined ? {} : { periodDate }),
    });
  });
}

describe('my leave balances (LEV-06)', () => {
  it('sums the ledger with carry-over, pending and future leave', async () => {
    const [annual] = (await balancesAt(w.budi, A)).filter((b) => b.leaveType.id === w.annual);
    expect(annual).toEqual({
      leaveType: {
        id: w.annual,
        code: 'ANNUAL',
        name: 'Cuti tahunan',
        color: 'blue',
        category: 'annual',
      },
      period: year,
      entitled: 12,
      carriedIn: 8,
      carriedExpiresOn: addDays(A, 15),
      // 8 carried, minus the 5 approved and the 1 pending day dated before they expire.
      expiringDays: 2,
      // The first day of the two-day leave is today; the second and next week's three are ahead.
      used: 1,
      scheduled: 4,
      pending: 1,
      adjusted: 1,
      expired: 0.5,
      carriedOut: 0,
      balance: 15.5,
      available: 14.5,
      eligibleFrom: '2025-01-08',
      nextGrant: { date: `${Y + 1}-01-01`, days: 12 },
      nextPeriodScheduled: 0,
    });
    const [before] = (await balancesAt(w.budi, `${Y - 1}-12-01`)).filter(
      (b) => b.leaveType.id === w.annual,
    );
    expect(before).toMatchObject({
      period: { start: `${Y - 1}-01-01`, end: `${Y - 1}-12-31` },
      balance: 0,
      pending: 0,
      nextGrant: { date: `${Y}-01-01`, days: 12 },
      nextPeriodScheduled: 5,
    });
  });

  it('answers my own balances only', async () => {
    const mine = await w.company.call(w.budi, 'GET', `/api/v1/me/leave/balances?periodStart=${A}`);
    expect(mine.statusCode, mine.body).toBe(200);
    const list = mine.json<Balance[]>();
    expect(list.every((b) => ['ANNUAL', 'LONG_REST'].includes(b.leaveType.code))).toBe(true);
    expect(list.find((b) => b.leaveType.id === w.annual)).toMatchObject({
      period: year,
      used: 0,
      scheduled: 5,
      pending: 1,
      balance: 15.5,
      available: 14.5,
    });
    const current = await w.company.call(w.budi, 'GET', '/api/v1/me/leave/balances');
    expect(current.json<Balance[]>()[0]?.period.start).toBe(`${today.slice(0, 4)}-01-01`);
    const andi = await w.company.call(w.andi, 'GET', `/api/v1/me/leave/balances?periodStart=${A}`);
    expect(andi.json<Balance[]>().find((b) => b.leaveType.id === w.annual)).toMatchObject({
      balance: 0,
      pending: 0,
      scheduled: 0,
    });
    const hr = await w.company.call(w.company.hr, 'GET', '/api/v1/me/leave/balances');
    expect(hr.statusCode).toBe(403);
    expect(problem(hr).code).toBe('NOT_AN_EMPLOYEE');
    const outsider = await w.company.call(w.company.outsider, 'GET', '/api/v1/me/leave/balances');
    expect(problem(outsider).code).toBe('TENANT_FORBIDDEN');
  });

  it('keeps each company’s leave to itself', async () => {
    const hired = await w.other.call(w.other.hr, 'POST', '/api/v1/employees', {
      email: w.budi.email,
      fullName: 'Budi Santoso',
      employeeNo: `E-${randomUUID().slice(0, 6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2024-01-08',
    });
    expect(hired.statusCode, hired.body).toBe(201);
    // The same person and session, in the other company.
    const budiThere = w.budi;
    const there = await w.other.call(
      budiThere,
      'GET',
      `/api/v1/me/leave/balances?periodStart=${A}`,
    );
    expect(there.statusCode, there.body).toBe(200);
    const annualThere = await typeId(w.other, 'ANNUAL');
    expect(there.json<Balance[]>().find((b) => b.leaveType.id === annualThere)).toMatchObject({
      balance: 0,
      pending: 0,
      scheduled: 0,
    });
    expect(there.json<Balance[]>().some((b) => b.leaveType.id === w.annual)).toBe(false);
    const requests = await w.other.call(budiThere, 'GET', '/api/v1/me/leave/requests');
    expect(requests.json()).toEqual({ data: [], nextCursor: null });
    const forbidden = await w.company.call(w.other.hr, 'GET', '/api/v1/me/leave/balances');
    expect(problem(forbidden).code).toBe('TENANT_FORBIDDEN');
  });
});

describe('my leave requests (LEV-06)', () => {
  type Page = {
    data: {
      id: string;
      employee: { id: string };
      status: string;
      origin: string;
      approval: { pendingApprovers: { fullName: string }[]; currentStep: number } | null;
    }[];
    nextCursor: string | null;
  };
  const list = async (who: Hired, query = '') => {
    const response = await w.company.call(who, 'GET', `/api/v1/me/leave/requests${query}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Page>();
  };
  const ids = (page: Page) => page.data.map((row) => row.id);

  it('lists my requests newest first, with the approval summary', async () => {
    const all = await list(w.budi);
    expect(ids(all)).toEqual([w.ids.sick, w.ids.c, w.ids.b, w.ids.a]);
    expect(all.data.every((row) => row.employee.id === w.budi.employeeId)).toBe(true);
    const pending = await list(w.budi, '?status=pending');
    expect(pending.data).toEqual([
      expect.objectContaining({
        id: w.ids.c,
        origin: 'self',
        approval: expect.objectContaining({
          currentStep: 1,
          pendingApprovers: [expect.objectContaining({ fullName: 'Andi Pratama' })],
        }),
      }),
    ]);
    expect(await list(w.andi)).toEqual({ data: [], nextCursor: null });
    const dewi = await list(w.dewi);
    expect(dewi.data).toEqual([
      expect.objectContaining({ status: 'approved', origin: 'hr', approval: null }),
    ]);
  });

  it('filters by status, type, year and end date, and pages', async () => {
    expect(ids(await list(w.budi, `?leaveTypeId=${w.sick}`))).toEqual([w.ids.sick]);
    expect(ids(await list(w.budi, `?status=approved&from=${addDays(A, 8)}`))).toEqual([
      w.ids.sick,
      w.ids.b,
    ]);
    expect(ids(await list(w.budi, `?year=${Y}`))).toHaveLength(4);
    expect(ids(await list(w.budi, `?year=${Y + 1}`))).toEqual([]);
    const first = await list(w.budi, '?limit=3');
    expect(ids(first)).toEqual([w.ids.sick, w.ids.c, w.ids.b]);
    expect(first.nextCursor).not.toBeNull();
    const second = await list(w.budi, `?limit=3&cursor=${first.nextCursor}`);
    expect(second).toMatchObject({ nextCursor: null });
    expect(ids(second)).toEqual([w.ids.a]);
    const bad = await w.company.call(w.budi, 'GET', '/api/v1/me/leave/requests?cursor=nope');
    expect(problem(bad).code).toBe('INVALID_CURSOR');
    const hr = await w.company.call(w.company.hr, 'GET', '/api/v1/me/leave/requests');
    expect(problem(hr).code).toBe('NOT_AN_EMPLOYEE');
  });
});

describe('my untracked leave usage (LEV-06)', () => {
  type Usage = {
    period: { start: string };
    types: { leaveType: { id: string; code: string }; days: number }[];
  };
  const usage = async (who: Hired, query = '') => {
    const response = await w.company.call(who, 'GET', `/api/v1/me/leave/usage${query}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Usage>();
  };
  const daysOf = (value: Usage, id: string) =>
    value.types.find((item) => item.leaveType.id === id)?.days;

  it('counts the approved days per untracked type in the leave year', async () => {
    const budi = await usage(w.budi, `?year=${Y}`);
    expect(budi.period).toEqual(year);
    expect(daysOf(budi, w.sick)).toBe(1);
    expect(budi.types.some((item) => item.leaveType.code === 'ANNUAL')).toBe(false);
    // Pending days do not count.
    expect(daysOf(await usage(w.cici, `?year=${Y}`), w.sick)).toBe(0);
    expect(daysOf(await usage(w.dewi, `?year=${Y}`), w.sick)).toBe(1);
    expect((await usage(w.budi)).period.start).toBe(`${today.slice(0, 4)}-01-01`);
    const hr = await w.company.call(w.company.hr, 'GET', '/api/v1/me/leave/usage');
    expect(problem(hr).code).toBe('NOT_AN_EMPLOYEE');
  });
});

describe('the team leave calendar (LEV-07)', () => {
  type Calendar = {
    from: string;
    to: string;
    scope: string;
    holidays: { date: string; name: string }[];
    days: {
      date: string;
      entries: {
        employee: {
          id: string;
          fullName: string;
          avatarUrl: string | null;
          positionTitle: string | null;
        };
        leaveType: { id: string; name: string; color: string };
        portion: string;
        status: string;
        requestId: string;
        canOpen: boolean;
      }[];
    }[];
  };
  const calendar = async (who: Hired | { token: string }, query = '', company = w.company) => {
    const response = await company.call(who, 'GET', `/api/v1/leave/calendar?${RANGE}${query}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Calendar>();
  };
  const people = (value: Calendar) =>
    value.days.map((day) => [
      day.date,
      day.entries.map((entry) => `${entry.employee.fullName}:${entry.portion}:${entry.status}`),
    ]);

  it('shows a manager their direct reports, pending requests marked, and the holidays', async () => {
    const view = await calendar(w.andi);
    expect(view).toMatchObject({ from: A, to: addDays(A, 6), scope: 'direct' });
    expect(view.holidays).toEqual([{ date: addDays(A, 4), name: 'Libur perusahaan' }]);
    expect(people(view)).toEqual([
      [A, ['Budi Santoso:full:approved', 'Siti Rahma:first_half:pending']],
      [addDays(A, 1), ['Budi Santoso:full:approved']],
    ]);
    expect(view.days[0]?.entries[0]).toEqual({
      employee: {
        id: w.budi.employeeId,
        fullName: 'Budi Santoso',
        avatarUrl: null,
        positionTitle: null,
      },
      leaveType: { id: w.annual, name: 'Cuti tahunan', color: 'blue' },
      portion: 'full',
      status: 'approved',
      requestId: w.ids.a,
      canOpen: true,
    });
  });

  it('adds indirect reports, filters by type and hides pending requests when asked', async () => {
    expect(people(await calendar(w.andi, '&scope=all'))).toEqual([
      [
        A,
        [
          'Budi Santoso:full:approved',
          'Cici Lestari:full:pending',
          'Siti Rahma:first_half:pending',
        ],
      ],
      [addDays(A, 1), ['Budi Santoso:full:approved']],
    ]);
    expect(people(await calendar(w.andi, `&scope=all&leaveTypeId=${w.sick}`))).toEqual([
      [A, ['Cici Lestari:full:pending']],
    ]);
    expect(people(await calendar(w.andi, '&scope=all&includePending=false'))).toEqual([
      [A, ['Budi Santoso:full:approved']],
      [addDays(A, 1), ['Budi Santoso:full:approved']],
    ]);
    expect(people(await calendar(w.budi))).toEqual([[A, ['Cici Lestari:full:pending']]]);
    expect(await calendar(w.dewi)).toMatchObject({ scope: 'direct', days: [] });
  });

  it('shows the whole company with leave.record.read only, with a department filter', async () => {
    const forbidden = await w.company.call(
      w.andi,
      'GET',
      `/api/v1/leave/calendar?${RANGE}&scope=company`,
    );
    expect(forbidden.statusCode).toBe(403);
    expect(problem(forbidden).code).toBe('FORBIDDEN');
    const company = await calendar(w.company.hr);
    expect(company.scope).toBe('company');
    expect(people(company)).toEqual([
      [
        A,
        [
          'Budi Santoso:full:approved',
          'Cici Lestari:full:pending',
          'Siti Rahma:first_half:pending',
        ],
      ],
      [addDays(A, 1), ['Budi Santoso:full:approved', 'Dewi Anggraini:full:approved']],
    ]);
    expect(people(await calendar(w.company.hr, `&departmentId=${w.opsId}`))).toEqual([
      [addDays(A, 1), ['Dewi Anggraini:full:approved']],
    ]);
  });

  it('opens an entry exactly when its request detail opens for the viewer', async () => {
    const opens = (value: Calendar) =>
      value.days.flatMap((day) =>
        day.entries.map((entry) => `${day.date} ${entry.employee.fullName}:${entry.canOpen}`),
      );
    // Andi approved Budi's leave and waits on Siti's; Cici's goes to Budi, her manager.
    expect(opens(await calendar(w.andi, '&scope=all'))).toEqual([
      `${A} Budi Santoso:true`,
      `${A} Cici Lestari:false`,
      `${A} Siti Rahma:true`,
      `${addDays(A, 1)} Budi Santoso:true`,
    ]);
    expect(opens(await calendar(w.budi))).toEqual([`${A} Cici Lestari:true`]);
    // leave.record.read opens everything, HR-recorded leave without an approval included.
    expect(opens(await calendar(w.company.hr))).toEqual([
      `${A} Budi Santoso:true`,
      `${A} Cici Lestari:true`,
      `${A} Siti Rahma:true`,
      `${addDays(A, 1)} Budi Santoso:true`,
      `${addDays(A, 1)} Dewi Anggraini:true`,
    ]);
    // The detail agrees.
    const detail = (who: Hired, id: string) =>
      w.company.call(who, 'GET', `/api/v1/leave-requests/${id}`);
    expect((await detail(w.andi, w.ids.cici)).statusCode).toBe(404);
    expect((await detail(w.andi, w.ids.siti)).statusCode).toBe(200);
    expect((await detail(w.budi, w.ids.cici)).statusCode).toBe(200);
    // The requester, who appears in no calendar of their own, by the same rule.
    const all = [w.ids.a, w.ids.siti, w.ids.cici];
    const relations = await runWithContext(
      {
        ...userContext(w.cici.userId),
        tenant: {
          companyId: w.company.companyId,
          permissions: { group: new Set(), company: new Set() },
        },
      },
      () =>
        app.get(DbContext).withTenant(w.company.companyId, async (tx) => {
          const requests = await tx
            .select()
            .from(leaveRequests)
            .where(inArray(leaveRequests.id, all));
          return app.get(LeaveRequestViews).relations(w.company.companyId, requests);
        }),
    );
    expect([...relations]).toEqual([[w.ids.cici, 'requester']]);
  });

  it('refuses a range over 42 days or ending before it starts', async () => {
    const long = await w.company.call(
      w.andi,
      'GET',
      `/api/v1/leave/calendar?from=${A}&to=${addDays(A, 42)}`,
    );
    expect(long.statusCode).toBe(422);
    expect(problem(long).code).toBe('DATE_RANGE_TOO_LONG');
    const ok = await w.company.call(
      w.andi,
      'GET',
      `/api/v1/leave/calendar?from=${A}&to=${addDays(A, 41)}`,
    );
    expect(ok.statusCode).toBe(200);
    const backwards = await w.company.call(
      w.andi,
      'GET',
      `/api/v1/leave/calendar?from=${A}&to=${addDays(A, -1)}`,
    );
    expect(problem(backwards).code).toBe('DATE_RANGE_INVALID');
  });

  it('shows nothing of another company', async () => {
    expect(await calendar(w.other.hr, '', w.other)).toMatchObject({ scope: 'company', days: [] });
    const crossed = await w.company.call(w.other.hr, 'GET', `/api/v1/leave/calendar?${RANGE}`);
    expect(problem(crossed).code).toBe('TENANT_FORBIDDEN');
  });

  it('follows the manager tree when a report moves to another manager', async () => {
    const moved = await w.company.call(
      w.company.hr,
      'PATCH',
      `/api/v1/employees/${w.siti.employeeId}`,
      {
        managerEmployeeId: w.dewi.employeeId,
      },
    );
    expect(moved.statusCode, moved.body).toBe(200);
    expect(people(await calendar(w.andi))).toEqual([
      [A, ['Budi Santoso:full:approved']],
      [addDays(A, 1), ['Budi Santoso:full:approved']],
    ]);
    expect(people(await calendar(w.dewi))).toEqual([[A, ['Siti Rahma:first_half:pending']]]);
  });
});

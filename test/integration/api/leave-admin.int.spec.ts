import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, asc, eq } from 'drizzle-orm';
import readXlsxFile from 'read-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, isoWeekdayOf, localDateOf } from '../../../src/attendance/time/local-time';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import type { Transaction } from '../../../src/db/db-context';
import {
  approvalInstances,
  auditLogs,
  files,
  leaveBalanceImportRows,
  leaveBalanceImports,
  leaveBulkGrants,
  leaveLedger,
  leaveRequestDays,
  leaveRequests,
  leaveSettings,
  leaveTypes,
  users,
} from '../../../src/db/schema';
import { LeaveAccrualTick } from '../../../src/leave/ledger/leave-accrual-tick';
import { LeaveReportExporter } from '../../../src/leave/reports/leave-report-exporter';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { notificationsOf } from '../../support/approvals';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { expectTenantIsolation } from '../../support/tenant-isolation';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;
const today = localDateOf('Asia/Jakarta', new Date());
const Y = Number(today.slice(0, 4));
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

/** The Monday at least `days` days from today. */
function monday(days: number): string {
  let date = addDays(today, days);
  while (isoWeekdayOf(date) !== 1) {
    date = addDays(date, 1);
  }
  return date;
}

/** The first working day from today (always closer than ANNUAL's 3 days of notice). */
function soon(): string {
  let date = today;
  while (isoWeekdayOf(date) > 5) {
    date = addDays(date, 1);
  }
  return date;
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superToken = await signIn(app, admin.email);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

interface Setup {
  readonly company: CompanyFixture;
  readonly andi: Hired;
  readonly budi: Hired;
  readonly annual: string;
  readonly sick: string;
}

const rows = <T>(companyId: string, fn: (tx: Transaction) => Promise<T>) =>
  asSystem(() => testDb.dbContext.withTenant(companyId, fn));

async function typeId(companyId: string, code: string): Promise<string> {
  const [type] = await rows(companyId, (tx) =>
    tx
      .select({ id: leaveTypes.id })
      .from(leaveTypes)
      .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.code, code))),
  );
  return type?.id ?? '';
}

async function setup(startDate = addDays(today, -200)): Promise<Setup> {
  const company = await setUpCompanyViaApi(app, testDb, superToken);
  const andi = await hireEmployee(app, testDb, company, { fullName: 'Andi Pratama' });
  const budi = await hireEmployee(app, testDb, company, {
    fullName: 'Budi Santoso',
    managerEmployeeId: andi.employeeId,
    joinDate: '2024-01-08',
  });
  await rows(company.companyId, (tx) =>
    tx
      .update(leaveSettings)
      .set({ leaveStartDate: startDate })
      .where(eq(leaveSettings.companyId, company.companyId)),
  );
  return {
    company,
    andi,
    budi,
    annual: await typeId(company.companyId, 'ANNUAL'),
    sick: await typeId(company.companyId, 'SICK'),
  };
}

const adjust = (
  s: Setup,
  body: Record<string, unknown>,
  key: string = randomUUID(),
  who: Hired = s.budi,
) =>
  s.company.call(
    s.company.hr,
    'POST',
    `/api/v1/leave/employees/${who.employeeId}/adjustments`,
    {
      leaveTypeId: s.annual,
      periodStart: today,
      reasonCode: 'correction',
      note: 'Koreksi saldo oleh HR',
      ...body,
    },
    { 'idempotency-key': key },
  );

const submit = (s: Setup, body: Record<string, unknown>) =>
  s.company.call(
    s.budi,
    'POST',
    '/api/v1/leave-requests',
    { leaveTypeId: s.annual, reason: 'Liburan keluarga', ...body },
    { 'idempotency-key': randomUUID() },
  );

const ledgerOf = (s: Setup, condition: ReturnType<typeof eq>) =>
  rows(s.company.companyId, (tx) =>
    tx
      .select()
      .from(leaveLedger)
      .where(condition)
      .orderBy(asc(leaveLedger.createdAt), asc(leaveLedger.id)),
  );

const auditOf = (companyId: string, entityType: string, action: string) =>
  rows(companyId, (tx) =>
    tx
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.companyId, companyId),
          eq(auditLogs.entityType, entityType),
          eq(auditLogs.action, action),
        ),
      ),
  );

describe('balance adjustments (LEV-08)', () => {
  it('adjusts a balance, below the negative limit too, and replays the key', async () => {
    const s = await setup();
    const key = randomUUID();
    const first = await adjust(s, { days: 10 }, key);
    expect(first.statusCode, first.body).toBe(201);
    const body = first.json<{
      entry: { id: string; days: number };
      balance: { balance: number };
    }>();
    expect(body).toMatchObject({
      entry: { days: 10, entryType: 'adjustment', reasonCode: 'correction' },
      balance: { adjusted: 10, balance: 10 },
    });
    const again = await adjust(s, { days: 10 }, key);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ entry: { id: string } }>().entry.id).toBe(body.entry.id);
    expect(problem(await adjust(s, { days: 9 }, key)).code).toBe('IDEMPOTENCY_KEY_REUSED');

    const below = await adjust(s, { days: -15, reasonCode: 'other' });
    expect(below.statusCode, below.body).toBe(201);
    expect(below.json()).toMatchObject({ balance: { balance: -5 } });

    expect(await notificationsOf(app, s.budi.userId, 'leave.balance.adjusted')).toHaveLength(2);
    const audited = await auditOf(s.company.companyId, 'leave_ledger_entry', 'create');
    expect(audited).toHaveLength(2);
    expect(audited[0]?.metadata).toMatchObject({ note: 'Koreksi saldo oleh HR' });

    for (const invalid of [{ days: 0 }, { days: 0.25 }, { days: 366 }, { note: 'pendek' }]) {
      expect(problem(await adjust(s, { days: 1, ...invalid })).code).toBe('VALIDATION_FAILED');
    }
  });

  it('refuses a closed or far leave year, a second opening balance and an untracked type', async () => {
    const s = await setup();
    const closed = await adjust(s, { days: 1, periodStart: `${Y - 1}-06-01` });
    expect(closed.statusCode).toBe(409);
    expect(problem(closed).code).toBe('LEAVE_PERIOD_CLOSED');
    expect(problem(await adjust(s, { days: 1, periodStart: `${Y + 2}-01-01` })).code).toBe(
      'LEAVE_PERIOD_INVALID',
    );
    const next = await adjust(s, { days: 1, periodStart: `${Y + 1}-03-01` });
    expect(next.statusCode, next.body).toBe(201);
    expect(next.json()).toMatchObject({
      entry: { period: { start: `${Y + 1}-01-01` }, effectiveDate: `${Y + 1}-01-01` },
    });
    const opening = await adjust(s, { days: 4, reasonCode: 'opening_balance' });
    expect(opening.statusCode).toBe(201);
    const second = await adjust(s, { days: 4, reasonCode: 'opening_balance' });
    expect(second.statusCode).toBe(409);
    expect(problem(second).code).toBe('OPENING_BALANCE_EXISTS');
    expect(problem(await adjust(s, { days: 1, leaveTypeId: s.sick })).code).toBe(
      'LEAVE_TYPE_NOT_TRACKED',
    );
    const settings = await s.company.call(s.company.hr, 'GET', '/api/v1/leave-settings');
    expect(settings.json()).toMatchObject({ openingBalanceRecorded: true });
  });

  it('keeps an ended employment to a payout or correction in the year of its end date', async () => {
    const s = await setup();
    await adjust(s, { days: 6 });
    const ended = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/employees/${s.budi.employeeId}/end`,
      { endDate: today, endReason: 'resigned' },
    );
    expect(ended.statusCode, ended.body).toBe(200);
    expect(problem(await adjust(s, { days: 1, reasonCode: 'extra_grant' })).code).toBe(
      'LEAVE_ADJUSTMENT_REASON_INVALID',
    );
    expect(
      problem(await adjust(s, { days: -1, reasonCode: 'payout', periodStart: `${Y + 1}-01-01` }))
        .code,
    ).toBe('LEAVE_PERIOD_INVALID');
    const payout = await adjust(s, {
      days: -6,
      reasonCode: 'payout',
      note: 'Uang penggantian hak',
    });
    expect(payout.statusCode, payout.body).toBe(201);
    expect(payout.json()).toMatchObject({ balance: { balance: 0 } });
    // An ended employment is not notified.
    expect(await notificationsOf(app, s.budi.userId, 'leave.balance.adjusted')).toHaveLength(1);

    const finals = await s.company.call(
      s.company.hr,
      'GET',
      '/api/v1/leave/balances?employmentStatus=ended',
    );
    expect(finals.json()).toMatchObject({
      data: [
        {
          employee: { id: s.budi.employeeId, status: 'ended', endDate: today },
          final: true,
          balance: { period: { start: `${Y}-01-01` }, adjusted: 0, balance: 0 },
        },
      ],
    });
  });
});

describe('the HR views (LEV-08)', () => {
  it('lists balances per employment, the ledger and one employee’s balances', async () => {
    const s = await setup();
    await adjust(s, { days: 6, note: 'Saldo dari sistem lama' });
    await hireEmployee(app, testDb, s.company, {
      fullName: 'Cici Magang',
      employmentType: 'intern',
    });
    await hireEmployee(app, testDb, s.company, { fullName: 'Dewi Lestari' });

    const page = await s.company.call(s.company.hr, 'GET', '/api/v1/leave/balances');
    expect(page.statusCode, page.body).toBe(200);
    const body = page.json<{
      leaveType: { code: string };
      data: { employee: { fullName: string }; final: boolean; balance: { balance: number } }[];
    }>();
    expect(body.leaveType.code).toBe('ANNUAL');
    // The intern is not eligible for annual leave and has no rows.
    expect(body.data.map((row) => [row.employee.fullName, row.balance.balance])).toEqual([
      ['Andi Pratama', 0],
      ['Budi Santoso', 6],
      ['Dewi Lestari', 0],
    ]);
    const first = await s.company.call(s.company.hr, 'GET', '/api/v1/leave/balances?limit=2');
    const cursor = first.json<{ nextCursor: string }>().nextCursor;
    const rest = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/balances?limit=2&cursor=${cursor}`,
    );
    expect(rest.json<{ data: { employee: { fullName: string } }[] }>().data).toMatchObject([
      { employee: { fullName: 'Dewi Lestari' } },
    ]);
    const searched = await s.company.call(s.company.hr, 'GET', '/api/v1/leave/balances?q=budi');
    expect(searched.json<{ data: unknown[] }>().data).toHaveLength(1);
    expect(
      problem(
        await s.company.call(s.company.hr, 'GET', `/api/v1/leave/balances?leaveTypeId=${s.sick}`),
      ).code,
    ).toBe('LEAVE_TYPE_NOT_TRACKED');

    const ledger = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/ledger?from=${addDays(today, -30)}&to=${today}`,
    );
    expect(ledger.statusCode, ledger.body).toBe(200);
    expect(ledger.json()).toMatchObject({
      data: [
        {
          employee: { id: s.budi.employeeId, fullName: 'Budi Santoso' },
          leaveType: { code: 'ANNUAL' },
          entryType: 'adjustment',
          days: 6,
          label: 'Penyesuaian HR: Saldo dari sistem lama',
          createdBy: { fullName: 'Hr Admin' },
        },
      ],
    });
    const tooLong = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/ledger?from=${Y - 1}-01-01&to=${Y}-01-01`,
    );
    expect(problem(tooLong).code).toBe('DATE_RANGE_TOO_LONG');

    const balances = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/employees/${s.budi.employeeId}/balances`,
    );
    expect(balances.json<unknown[]>()[0]).toMatchObject({
      leaveType: { code: 'ANNUAL' },
      balance: 6,
    });
  });

  it('guards every endpoint with its permission', async () => {
    const s = await setup();
    const range = `from=${today}&to=${today}`;
    const id = s.budi.employeeId;
    for (const [method, url] of [
      ['GET', '/api/v1/leave/balances', 'leave.balance.read'],
      ['GET', `/api/v1/leave/ledger?${range}`, 'leave.balance.read'],
      ['GET', `/api/v1/leave/employees/${id}/balances`, 'leave.balance.read'],
      ['POST', `/api/v1/leave/employees/${id}/adjustments`, 'leave.balance.adjust'],
      ['POST', `/api/v1/leave/employees/${id}/leave-requests`, 'leave.request.manage'],
      ['POST', `/api/v1/leave/employees/${id}/leave-requests/preview`, 'leave.request.manage'],
      ['POST', '/api/v1/leave/bulk-grants/preview', 'leave.balance.adjust'],
      ['POST', '/api/v1/leave/bulk-grants', 'leave.balance.adjust'],
      ['GET', `/api/v1/leave-requests?${range}`, 'leave.record.read'],
      ['POST', `/api/v1/leave-requests/${randomUUID()}/hr-cancel`, 'leave.request.manage'],
      ['GET', '/api/v1/leave/reports/balances/export', 'leave.report.export'],
      ['GET', '/api/v1/leave-balance-imports', 'leave.balance.adjust'],
      ['GET', '/api/v1/leave-balance-imports/template', 'leave.balance.adjust'],
    ] as const) {
      const response = await s.company.call(
        s.budi,
        method,
        url,
        method === 'POST' ? {} : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(problem(response).code, url).toBe('FORBIDDEN');
    }
  });
});

describe('HR-recorded leave and HR cancellation (LEV-08)', () => {
  it('records leave approved at once, with usage and no approval instance', async () => {
    const s = await setup();
    await adjust(s, { days: 5 });
    const key = randomUUID();
    const body = {
      leaveTypeId: s.annual,
      startDate: soon(),
      endDate: soon(),
      reason: 'Sakit mendadak, izin lewat telepon',
      hrNote: 'Dicatat atas permintaan atasan',
    };
    const recorded = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave/employees/${s.budi.employeeId}/leave-requests`,
      body,
      { 'idempotency-key': key },
    );
    expect(recorded.statusCode, recorded.body).toBe(201);
    const request = recorded.json<{ id: string }>();
    expect(recorded.json()).toMatchObject({
      status: 'approved',
      origin: 'hr',
      approval: null,
      decisionNote: 'Dicatat atas permintaan atasan',
      daysCount: 1,
      periods: [{ days: -1 }],
    });
    const usage = await ledgerOf(s, eq(leaveLedger.leaveRequestId, request.id));
    expect(usage.map((row) => [row.entryType, row.days, row.reasonCode])).toEqual([
      ['usage', -1, 'hr'],
    ]);
    const instances = await rows(s.company.companyId, (tx) =>
      tx.select().from(approvalInstances).where(eq(approvalInstances.requestId, request.id)),
    );
    expect(instances).toEqual([]);
    expect(await notificationsOf(app, s.budi.userId, 'leave.request.recorded')).toHaveLength(1);
    const [audit] = await auditOf(s.company.companyId, 'leave_request', 'record');
    expect(audit?.metadata).toMatchObject({
      hrNote: 'Dicatat atas permintaan atasan',
      ledgerEntryIds: [usage[0]?.id],
    });

    const replay = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave/employees/${s.budi.employeeId}/leave-requests`,
      body,
      { 'idempotency-key': key },
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json<{ id: string }>().id).toBe(request.id);
    const noNote = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave/employees/${s.budi.employeeId}/leave-requests`,
      { ...body, hrNote: undefined },
      { 'idempotency-key': randomUUID() },
    );
    expect(problem(noNote).code).toBe('VALIDATION_FAILED');

    const listed = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave-requests?from=${addDays(today, -7)}&to=${addDays(today, 7)}&origin=hr&q=budi`,
    );
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json<{ data: { id: string }[] }>().data.map((row) => row.id)).toEqual([
      request.id,
    ]);
    const none = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave-requests?from=${addDays(today, -7)}&to=${addDays(today, 7)}&origin=self`,
    );
    expect(none.json<{ data: unknown[] }>().data).toEqual([]);
  });

  it('previews recorded leave with the HR rules and the days and balance the HR submit uses', async () => {
    interface Preview {
      days: { date: string; counted: boolean }[];
      daysCount: number;
      periods: { periodStart: string; available: number; requested: number; after: number }[];
      attachment: { required: boolean; allowed: boolean };
      errors: { code: string }[];
    }
    const s = await setup();
    await adjust(s, { days: 5 });
    const path = `/api/v1/leave/employees/${s.budi.employeeId}/leave-requests`;
    const preview = (who: Hired | { token: string }, url: string, body: Record<string, unknown>) =>
      s.company.call(who, 'POST', url, body);
    const range = { leaveTypeId: s.annual, startDate: soon(), endDate: soon() };

    const first = await preview(s.company.hr, `${path}/preview`, range);
    expect(first.statusCode, first.body).toBe(200);
    const before = first.json<Preview>();
    expect(before).toMatchObject({
      daysCount: 1,
      attachment: { required: false, allowed: false },
      errors: [],
    });
    expect(before.periods).toHaveLength(1);
    // The employee's own preview keeps the notice rule that HR skips.
    const own = await preview(s.budi, '/api/v1/leave-requests/preview', range);
    expect(own.json<Preview>().errors.map((error) => error.code)).toEqual([
      'LEAVE_NOTICE_TOO_SHORT',
    ]);
    // Reads only.
    const requestsOfBudi = () =>
      rows(s.company.companyId, (tx) =>
        tx.select().from(leaveRequests).where(eq(leaveRequests.employeeId, s.budi.employeeId)),
      );
    expect(await requestsOfBudi()).toEqual([]);

    const recorded = await s.company.call(
      s.company.hr,
      'POST',
      path,
      { ...range, reason: 'Keperluan keluarga mendadak', hrNote: 'Dicatat oleh HR' },
      { 'idempotency-key': randomUUID() },
    );
    expect(recorded.statusCode, recorded.body).toBe(201);
    const request = recorded.json<{
      daysCount: number;
      days: { date: string }[];
      periods: { periodStart: string; days: number }[];
    }>();
    expect(request.daysCount).toBe(before.daysCount);
    expect(request.days.map((day) => day.date)).toEqual(
      before.days.filter((day) => day.counted).map((day) => day.date),
    );
    expect(request.periods).toEqual(
      before.periods.map((period) => ({
        periodStart: period.periodStart,
        days: -period.requested,
      })),
    );
    // What the preview left is what is available once the leave is recorded.
    const after = (await preview(s.company.hr, `${path}/preview`, range)).json<Preview>();
    expect(after.periods[0]?.available).toBe(before.periods[0]?.after);
    expect(after.errors.map((error) => error.code)).toEqual(['LEAVE_OVERLAP']);

    // Two days of sick leave: the employee needs an attachment, HR does not.
    const sick = { leaveTypeId: s.sick, startDate: monday(10), endDate: addDays(monday(10), 1) };
    const ownSick = (await preview(s.budi, '/api/v1/leave-requests/preview', sick)).json<Preview>();
    expect(ownSick).toMatchObject({
      daysCount: 2,
      attachment: { required: true, allowed: true },
      errors: [{ code: 'LEAVE_ATTACHMENT_REQUIRED' }],
    });
    expect((await preview(s.company.hr, `${path}/preview`, sick)).json()).toMatchObject({
      daysCount: 2,
      attachment: { required: false, allowed: true },
      errors: [],
    });

    // An employee of another company or none, and an ended employment.
    const other = await setUpCompanyViaApi(app, testDb, superToken);
    const stranger = await hireEmployee(app, testDb, other, { fullName: 'Orang Lain' });
    for (const id of [stranger.employeeId, randomUUID()]) {
      const missing = await preview(
        s.company.hr,
        `/api/v1/leave/employees/${id}/leave-requests/preview`,
        range,
      );
      expect(missing.statusCode).toBe(404);
      expect(problem(missing).code).toBe('NOT_FOUND');
    }
    const eko = await hireEmployee(app, testDb, s.company, { fullName: 'Eko Prasetyo' });
    const ended = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/employees/${eko.employeeId}/end`,
      { endDate: today, endReason: 'resigned' },
    );
    expect(ended.statusCode, ended.body).toBe(200);
    const refused = await preview(
      s.company.hr,
      `/api/v1/leave/employees/${eko.employeeId}/leave-requests/preview`,
      range,
    );
    expect(refused.statusCode).toBe(409);
    expect(problem(refused).code).toBe('EMPLOYMENT_ENDED');
  });

  it('cancels pending and approved leave, including one with a pending cancellation', async () => {
    const s = await setup();
    await adjust(s, { days: 10 });
    const pending = (await submit(s, { startDate: monday(10), endDate: monday(10) })).json<{
      id: string;
    }>();
    const cancelled = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave-requests/${pending.id}/hr-cancel`,
      { reason: 'Kebutuhan operasional' },
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({
      status: 'cancelled',
      cancelKind: 'hr',
      cancelReason: 'Kebutuhan operasional',
      approval: { status: 'cancelled' },
      days: [{ active: false }],
    });

    const approved = (await submit(s, { startDate: monday(20), endDate: monday(20) })).json<{
      id: string;
      approval: { id: string };
    }>();
    await s.company.call(s.andi, 'POST', `/api/v1/approvals/${approved.approval.id}/approve`, {
      step: 1,
    });
    const asked = await s.company.call(
      s.budi,
      'POST',
      `/api/v1/leave-requests/${approved.id}/cancellations`,
      { reason: 'Rencana berubah' },
      { 'idempotency-key': randomUUID() },
    );
    expect(asked.statusCode, asked.body).toBe(201);
    const direct = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave-requests/${approved.id}/hr-cancel`,
      { reason: 'Proyek dibatalkan' },
    );
    expect(direct.statusCode, direct.body).toBe(200);
    expect(direct.json()).toMatchObject({
      status: 'cancelled',
      cancelKind: 'hr',
      cancellation: { status: 'cancelled' },
      periods: [{ days: 0 }],
    });
    const ledger = await ledgerOf(s, eq(leaveLedger.leaveRequestId, approved.id));
    expect(ledger.map((row) => [row.entryType, row.days, row.reasonCode])).toEqual([
      ['usage', -1, 'approval'],
      ['reversal', 1, 'hr'],
    ]);
    const active = await rows(s.company.companyId, (tx) =>
      tx
        .select()
        .from(leaveRequestDays)
        .where(
          and(eq(leaveRequestDays.leaveRequestId, approved.id), eq(leaveRequestDays.active, true)),
        ),
    );
    expect(active).toEqual([]);
    const again = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/leave-requests/${approved.id}/hr-cancel`,
      { reason: 'Proyek dibatalkan' },
    );
    expect(problem(again).code).toBe('LEAVE_REQUEST_NOT_CANCELLABLE');
    expect(await notificationsOf(app, s.budi.userId, 'leave.request.cancelled_by_hr')).toHaveLength(
      2,
    );
    expect(await auditOf(s.company.companyId, 'leave_request', 'hr_cancel')).toHaveLength(2);
  });
});

describe('bulk grants (LEV-08)', () => {
  it('grants with the policy once, so the tick writes nothing twice, and adds fixed grants', async () => {
    const s = await setup(`${Y}-01-02`);
    const cici = await hireEmployee(app, testDb, s.company, {
      fullName: 'Cici Magang',
      employmentType: 'intern',
    });
    const dewi = await hireEmployee(app, testDb, s.company, { fullName: 'Dewi Lestari' });
    await s.company.call(s.company.hr, 'POST', `/api/v1/employees/${dewi.employeeId}/end`, {
      endDate: today,
      endReason: 'resigned',
    });
    const people = [s.andi, s.budi, cici, dewi].map((who) => who.employeeId);
    const next = `${Y + 1}-01-01`;
    const preview = await s.company.call(
      s.company.hr,
      'POST',
      '/api/v1/leave/bulk-grants/preview',
      {
        leaveTypeId: s.annual,
        periodStart: next,
        mode: 'policy',
        employeeIds: people,
      },
    );
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      granted: 2,
      skipped: 2,
      items: [
        { fullName: 'Andi Pratama', days: 12, skipReason: null },
        { fullName: 'Budi Santoso', days: 12, skipReason: null },
        { fullName: 'Cici Magang', days: null, skipReason: 'not_eligible' },
        { fullName: 'Dewi Lestari', days: null, skipReason: 'employment_ended' },
      ],
    });
    const thisYear = await s.company.call(
      s.company.hr,
      'POST',
      '/api/v1/leave/bulk-grants/preview',
      {
        leaveTypeId: s.annual,
        periodStart: today,
        mode: 'policy',
        employeeIds: [s.budi.employeeId],
      },
    );
    expect(thisYear.json()).toMatchObject({ items: [{ skipReason: 'before_start_date' }] });

    const key = randomUUID();
    const body = {
      leaveTypeId: s.annual,
      periodStart: next,
      mode: 'policy',
      employeeIds: people,
      note: 'Hak cuti tahun depan diberikan lebih awal',
    };
    const created = await s.company.call(s.company.hr, 'POST', '/api/v1/leave/bulk-grants', body, {
      'idempotency-key': key,
    });
    expect(created.statusCode, created.body).toBe(201);
    const grant = created.json<{ id: string }>();
    expect(created.json()).toMatchObject({ granted: 2, skipped: 2 });
    const replay = await s.company.call(s.company.hr, 'POST', '/api/v1/leave/bulk-grants', body, {
      'idempotency-key': key,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<{ id: string }>().id).toBe(grant.id);
    const grants = () =>
      ledgerOf(s, eq(leaveLedger.employeeId, s.budi.employeeId)).then((list) =>
        list.filter((row) => row.entryType === 'grant' && row.periodStart === next),
      );
    expect((await grants()).map((row) => [row.days, row.idempotencyKey, row.bulkGrantId])).toEqual([
      [12, `grant:${s.budi.employeeId}:${s.annual}:${next}`, grant.id],
    ]);
    const again = await s.company.call(s.company.hr, 'POST', '/api/v1/leave/bulk-grants/preview', {
      leaveTypeId: s.annual,
      periodStart: next,
      mode: 'policy',
      employeeIds: [s.budi.employeeId],
    });
    expect(again.json()).toMatchObject({ items: [{ skipReason: 'already_granted' }] });
    await asSystem(() =>
      app.get(LeaveAccrualTick).runCompany(s.company.companyId, new Date(`${next}T00:30:00+07:00`)),
    );
    expect(await grants()).toHaveLength(1);
    expect(await notificationsOf(app, s.budi.userId, 'leave.balance.adjusted')).toEqual([]);

    const fixed = await s.company.call(
      s.company.hr,
      'POST',
      '/api/v1/leave/bulk-grants',
      {
        leaveTypeId: s.annual,
        periodStart: today,
        mode: 'fixed',
        days: 2,
        note: 'Hak tambahan ulang tahun perusahaan',
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(fixed.statusCode, fixed.body).toBe(201);
    expect(fixed.json()).toMatchObject({ granted: 2, skipped: 1 });
    const extra = await ledgerOf(s, eq(leaveLedger.bulkGrantId, fixed.json<{ id: string }>().id));
    expect(extra.map((row) => [row.entryType, row.days, row.reasonCode]).sort()).toEqual([
      ['adjustment', 2, 'extra_grant'],
      ['adjustment', 2, 'extra_grant'],
    ]);
    expect(await notificationsOf(app, s.budi.userId, 'leave.balance.adjusted')).toHaveLength(1);
    const stored = await rows(s.company.companyId, (tx) => tx.select().from(leaveBulkGrants));
    expect(stored.map((row) => [row.mode, row.employeeCount, row.skippedCount]).sort()).toEqual([
      ['fixed', 2, 1],
      ['policy', 2, 2],
    ]);
    expect(await auditOf(s.company.companyId, 'leave_bulk_grant', 'create')).toHaveLength(2);

    const empty = await s.company.call(
      s.company.hr,
      'POST',
      '/api/v1/leave/bulk-grants',
      { ...body, mode: 'fixed', days: 1, employeeIds: [cici.employeeId] },
      { 'idempotency-key': randomUUID() },
    );
    expect(problem(empty).code).toBe('BULK_GRANT_EMPTY');
    const untracked = await s.company.call(
      s.company.hr,
      'POST',
      '/api/v1/leave/bulk-grants/preview',
      {
        leaveTypeId: s.sick,
        periodStart: today,
        mode: 'fixed',
        days: 1,
      },
    );
    expect(problem(untracked).code).toBe('LEAVE_TYPE_NOT_TRACKED');
    const both = await s.company.call(s.company.hr, 'POST', '/api/v1/leave/bulk-grants/preview', {
      leaveTypeId: s.annual,
      periodStart: today,
      mode: 'policy',
      days: 1,
    });
    expect(problem(both).code).toBe('VALIDATION_FAILED');
  });
});

describe('exports (LEV-08)', () => {
  it('downloads the views in the downloader’s language and refuses too many rows', async () => {
    const s = await setup();
    await adjust(s, { days: 6 });
    const company = (await s.company.call(s.company.hr, 'GET', '/api/v1/company')).json<{
      code: string;
    }>();
    const xlsx = await s.company.call(
      s.company.hr,
      'GET',
      '/api/v1/leave/reports/balances/export?format=xlsx',
    );
    expect(xlsx.statusCode, xlsx.body).toBe(200);
    expect(xlsx.headers['content-type']).toBe(XLSX);
    expect(xlsx.headers['content-disposition']).toContain(`cuti-saldo-${company.code}-${Y}.xlsx`);
    expect(xlsx.headers['cache-control']).toBe('no-store');
    const [sheet] = await readXlsxFile(xlsx.rawPayload);
    expect(sheet?.sheet).toBe('Saldo');
    expect(sheet?.data[0]?.slice(0, 2)).toEqual(['No. pegawai', 'Nama']);
    expect(sheet?.data.map((row) => row[1])).toContain('Budi Santoso');

    const month = `from=${today.slice(0, 7)}-01&to=${lastDayOf(today)}`;
    const csv = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/reports/ledger/export?format=csv&${month}`,
    );
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.headers['content-disposition']).toContain(
      `cuti-mutasi-${company.code}-${today.slice(0, 7)}.csv`,
    );
    expect(csv.body.startsWith('﻿Tanggal,No. pegawai,Nama')).toBe(true);
    expect(
      problem(await s.company.call(s.company.hr, 'GET', '/api/v1/leave/reports/requests/export'))
        .code,
    ).toBe('DATE_RANGE_REQUIRED');

    await testDb.db.update(users).set({ locale: 'en' }).where(eq(users.id, s.company.hr.id));
    const english = await s.company.call(
      s.company.hr,
      'GET',
      `/api/v1/leave/reports/requests/export?format=csv&${month}`,
    );
    expect(english.statusCode, english.body).toBe(200);
    expect(english.headers['content-disposition']).toContain(`leave-requests-${company.code}-`);
    expect(english.body.startsWith('﻿Employee no.,Name')).toBe(true);

    const exporter = app.get(LeaveReportExporter);
    exporter.maxRows = 1;
    try {
      const tooLarge = await s.company.call(
        s.company.hr,
        'GET',
        '/api/v1/leave/reports/balances/export?format=csv',
      );
      expect(tooLarge.statusCode).toBe(422);
      expect(tooLarge.json()).toMatchObject({ code: 'EXPORT_TOO_LARGE', rowCount: 2, maxRows: 1 });
    } finally {
      exporter.maxRows = 100_000;
    }
    const exports = await auditOf(s.company.companyId, 'leave_report', 'export');
    expect(exports.map((row) => row.metadata?.view).sort()).toEqual([
      'balances',
      'ledger',
      'requests',
    ]);
    expect(exports.find((row) => row.metadata?.view === 'ledger')?.metadata).toMatchObject({
      format: 'csv',
      rowCount: 1,
    });
  });
});

describe('tenant isolation of the LEV-08 tables', () => {
  const newType = async (companyId: string, tx: Transaction) => {
    const [type] = await tx
      .insert(leaveTypes)
      .values({
        companyId,
        code: 'ANNUAL',
        name: 'Cuti tahunan',
        category: 'annual',
        color: 'blue',
        paid: true,
      })
      .returning({ id: leaveTypes.id });
    return type?.id ?? '';
  };
  const newImport = async (companyId: string, tx: Transaction) => {
    const [file] = await tx
      .insert(files)
      .values({
        companyId,
        purpose: 'import',
        storageKey: `company/${companyId}/import/${randomUUID()}`,
        originalName: 'saldo.csv',
        mimeType: 'text/csv',
        sizeBytes: 10,
      })
      .returning({ id: files.id });
    const [row] = await tx
      .insert(leaveBalanceImports)
      .values({ companyId, fileId: file?.id ?? '', format: 'csv' })
      .returning({ id: leaveBalanceImports.id });
    return row?.id ?? '';
  };

  it('isolates the bulk grants', async () => {
    await expectTenantIsolation(testDb, leaveBulkGrants, async (companyId, tx) => {
      const [row] = await tx
        .insert(leaveBulkGrants)
        .values({
          companyId,
          leaveTypeId: await newType(companyId, tx),
          periodStart: '2027-01-01',
          mode: 'fixed',
          days: 1,
          note: 'Hak tambahan',
          employeeCount: 1,
          skippedCount: 0,
          idempotencyKey: randomUUID(),
          requestHash: Buffer.from('x'),
        })
        .returning({ id: leaveBulkGrants.id });
      return row?.id ?? '';
    });
  });

  it('isolates the imports and their rows', async () => {
    await expectTenantIsolation(testDb, leaveBalanceImports, newImport);
    await expectTenantIsolation(testDb, leaveBalanceImportRows, async (companyId, tx) => {
      const [row] = await tx
        .insert(leaveBalanceImportRows)
        .values({
          companyId,
          importId: await newImport(companyId, tx),
          rowNo: 2,
          data: { cells: [], values: {} },
          status: 'invalid',
        })
        .returning({ id: leaveBalanceImportRows.id });
      return row?.id ?? '';
    });
  });
});

function lastDayOf(date: string): string {
  const [year = 1970, month = 1] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { AttendanceReportsService } from '../../../src/attendance/reports/attendance-reports.service';
import { zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, users } from '../../../src/db/schema';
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

const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };
const FAR = { latitude: -6.2615, longitude: 107.0012, accuracyM: 15 };

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
let opsId: string;
const people = {} as Record<'andi' | 'rina' | 'eko', Hired>;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

async function clock(
  person: Hired,
  kind: 'in' | 'out',
  date: string,
  time: string,
  location: typeof NEAR_HQ | null = NEAR_HQ,
) {
  const [hours = 0, minutes = 0] = time.split(':').map(Number);
  const instant = zonedInstant(date, hours * 60 + minutes, 'Asia/Jakarta');
  await runWithContext(userContext(person.userId), () =>
    app
      .get(ClockService)
      .record(
        a.companyId,
        randomUUID(),
        { kind, location, deviceTime: instant.toISOString() },
        instant,
      ),
  );
}

async function report<T>(who: { token: string }, path: string): Promise<T> {
  const response = await a.call(who, 'GET', `/api/v1/attendance/reports/${path}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<T>();
}

interface Recap {
  employee: { employeeId: string; fullName: string };
  expectedDays: number;
  presentDays: number;
  lateDays: number;
  lateMinutes: number;
  absentDays: number;
  incompleteDays: number;
  workedMinutes: number;
  flaggedEvents: { outsideLocation: number };
}

interface Daily {
  employee: { fullName: string };
  date: string;
  status: string;
  firstInPlace: { nearestLocation: { code: string } | null; withinLocation: boolean } | null;
  lastOutAt: string | null;
}

interface EventRow {
  employee: { fullName: string };
  kind: string;
  latitude: number | null;
  flags: string[];
}

function audits(entityType: string, action: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, entityType), eq(auditLogs.action, action)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  const token = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, token);
  b = await setUpCompanyViaApi(app, testDb, token);
  await a.call(a.admin, 'POST', '/api/v1/work-locations', {
    name: 'Kantor Pusat',
    code: 'HQ',
    ...HQ,
  });
  await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
    attendanceStartDate: '2026-11-02',
  });
  opsId = (
    await a.call(a.admin, 'POST', '/api/v1/departments', { name: 'Operasional', code: 'OPS' })
  ).json<{ id: string }>().id;
  const hire = (fullName: string, payload: Record<string, unknown> = {}) =>
    hireEmployee(app, testDb, a, { fullName, joinDate: '2026-01-05', ...payload });
  people.andi = await hire('Andi Report');
  people.rina = await hire('Rina Report', {
    departmentId: opsId,
    employmentType: 'contract',
  });
  people.eko = await hire('Eko Report');
  for (const person of Object.values(people)) {
    await a.call(person, 'POST', '/api/v1/attendance/consent', { version: 1 });
  }
  // Monday 2026-11-02 to Wednesday 2026-11-04 (a fixed 08:00–17:00 schedule).
  await clock(people.rina, 'in', '2026-11-02', '08:15');
  await clock(people.rina, 'out', '2026-11-02', '17:00');
  await clock(people.rina, 'in', '2026-11-03', '07:55', FAR);
  await clock(people.rina, 'out', '2026-11-03', '17:05');
  await clock(people.andi, 'in', '2026-11-02', '07:50');
  await clock(people.andi, 'out', '2026-11-02', '17:10');
  await clock(people.andi, 'in', '2026-11-03', '07:58');
  await clock(people.eko, 'in', '2026-11-02', '08:00');
  await clock(people.eko, 'out', '2026-11-02', '17:00');
  const ended = await a.call(a.hr, 'POST', `/api/v1/employees/${people.eko.employeeId}/end`, {
    endDate: '2026-11-03',
    endReason: 'resigned',
  });
  expect(ended.statusCode, ended.body).toBe(200);
  await asSystem(() =>
    app.get(AttendanceDaysService).computeRange(a.companyId, null, '2026-11-02', '2026-11-04'),
  );
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const PERIOD = 'from=2026-11-02&to=2026-11-04';

describe('GET /api/v1/attendance/reports/recap', () => {
  it('adds up each employee of the period, by name', async () => {
    const recap = await report<{ data: Recap[]; nextCursor: string | null }>(
      a.hr,
      `recap?${PERIOD}`,
    );
    expect(recap.data.map((row) => row.employee.fullName)).toEqual([
      'Andi Report',
      'Eko Report',
      'Rina Report',
    ]);
    expect(recap.data[2]).toMatchObject({
      expectedDays: 3,
      presentDays: 2,
      lateDays: 1,
      lateMinutes: 15,
      absentDays: 1,
      incompleteDays: 0,
      workedMinutes: 465 + 490,
      flaggedEvents: { outsideLocation: 1 },
    });
    expect(recap.data[0]).toMatchObject({ presentDays: 2, incompleteDays: 1, absentDays: 1 });
    // Eko's employment ended on the 3rd: the 4th is not his.
    expect(recap.data[1]).toMatchObject({ expectedDays: 2, presentDays: 1, absentDays: 1 });
  });

  it('applies the filters and leaves out employments outside the period', async () => {
    const names = async (query: string) =>
      (await report<{ data: Recap[] }>(a.hr, `recap?${query}`)).data.map(
        (row) => row.employee.fullName,
      );
    expect(await names(`${PERIOD}&departmentId=${opsId}`)).toEqual(['Rina Report']);
    expect(await names(`${PERIOD}&employmentType=contract&workArrangement=office`)).toEqual([
      'Rina Report',
    ]);
    expect(await names(`${PERIOD}&workArrangement=field`)).toEqual([]);
    expect(await names(`${PERIOD}&q=andi`)).toEqual(['Andi Report']);
    expect(await names('from=2026-11-04&to=2026-11-30')).toEqual(['Andi Report', 'Rina Report']);
  });

  it('pages with a cursor', async () => {
    const first = await report<{ data: Recap[]; nextCursor: string }>(
      a.hr,
      `recap?${PERIOD}&limit=2`,
    );
    expect(first.data).toHaveLength(2);
    const second = await report<{ data: Recap[]; nextCursor: string | null }>(
      a.hr,
      `recap?${PERIOD}&limit=2&cursor=${first.nextCursor}`,
    );
    expect(second.data.map((row) => row.employee.fullName)).toEqual(['Rina Report']);
    expect(second.nextCursor).toBeNull();
  });

  it('limits the period', async () => {
    const tooLong = await a.call(
      a.hr,
      'GET',
      '/api/v1/attendance/reports/recap?from=2026-09-01&to=2026-12-01',
    );
    expect(problem(tooLong).code).toBe('DATE_RANGE_TOO_LONG');
    const daily = await a.call(
      a.hr,
      'GET',
      '/api/v1/attendance/reports/daily?from=2026-11-01&to=2026-12-02',
    );
    expect(problem(daily).code).toBe('DATE_RANGE_TOO_LONG');
    const reversed = await a.call(
      a.hr,
      'GET',
      '/api/v1/attendance/reports/events?from=2026-11-04&to=2026-11-02',
    );
    expect(problem(reversed).code).toBe('DATE_RANGE_INVALID');
  });

  it('needs attendance.report.read, and keeps companies apart', async () => {
    const employee = await a.call(people.andi, 'GET', `/api/v1/attendance/reports/recap?${PERIOD}`);
    expect(problem(employee).code).toBe('FORBIDDEN');
    expect((await report<{ data: Recap[] }>(a.admin, `recap?${PERIOD}`)).data).toHaveLength(3);
    const other = await b.call(b.hr, 'GET', `/api/v1/attendance/reports/recap?${PERIOD}`);
    expect(other.statusCode).toBe(200);
    const ids = new Set(Object.values(people).map((person) => person.employeeId));
    expect(
      other.json<{ data: Recap[] }>().data.some((row) => ids.has(row.employee.employeeId)),
    ).toBe(false);
    const events = await b.call(b.hr, 'GET', `/api/v1/attendance/reports/events?${PERIOD}`);
    expect(events.json<{ data: EventRow[] }>().data).toEqual([]);
  });
});

describe('GET /api/v1/attendance/reports/daily', () => {
  it('lists each day with its places, filtered by status', async () => {
    const daily = await report<{ data: Daily[] }>(a.hr, `daily?${PERIOD}&q=rina`);
    expect(daily.data.map((row) => [row.date, row.status])).toEqual([
      ['2026-11-02', 'present'],
      ['2026-11-03', 'present'],
      ['2026-11-04', 'absent'],
    ]);
    expect(daily.data[0]?.firstInPlace).toMatchObject({
      nearestLocation: { code: 'HQ' },
      withinLocation: true,
    });
    expect(daily.data[1]?.firstInPlace).toMatchObject({ withinLocation: false });
    const incomplete = await report<{ data: Daily[] }>(a.hr, `daily?${PERIOD}&status=incomplete`);
    expect(incomplete.data.map((row) => [row.employee.fullName, row.date, row.lastOutAt])).toEqual([
      ['Andi Report', '2026-11-03', null],
    ]);
  });
});

describe('GET /api/v1/attendance/reports/events', () => {
  it('lists the clock events with coordinates and audits the location view once a day', async () => {
    const before = (await audits('attendance_location', 'view')).length;
    const events = await report<{ data: EventRow[] }>(a.hr, `events?${PERIOD}`);
    expect(events.data).toHaveLength(9);
    expect(events.data[0]).toMatchObject({
      employee: { fullName: 'Andi Report' },
      kind: 'in',
      latitude: NEAR_HQ.latitude,
    });
    const flagged = await report<{ data: EventRow[] }>(
      a.hr,
      `events?${PERIOD}&flags=outside_location,offline`,
    );
    expect(flagged.data.map((row) => [row.employee.fullName, row.flags])).toEqual([
      ['Rina Report', ['outside_location']],
    ]);
    const after = await audits('attendance_location', 'view');
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({
      actorUserId: a.hr.id,
      metadata: { view: 'report', from: '2026-11-02', to: '2026-11-04' },
    });
  });
});

describe('GET /api/v1/attendance/reports/{view}/export', () => {
  it('downloads XLSX with the file name and audits the export', async () => {
    const response = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/reports/recap/export?from=2026-11-01&to=2026-11-30&departmentId=${opsId}&format=xlsx`,
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="absensi-rekap-[A-Z0-9-]+-2026-11\.xlsx"/,
    );
    expect(response.rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');
    expect((await audits('attendance_report', 'export')).at(-1)).toMatchObject({
      actorUserId: a.hr.id,
      entityId: null,
      metadata: {
        view: 'recap',
        format: 'xlsx',
        filters: { from: '2026-11-01', to: '2026-11-30', departmentId: opsId },
        rowCount: 1,
      },
    });
  });

  it("writes CSV in the downloader's language", async () => {
    await testDb.db.update(users).set({ locale: 'en' }).where(eq(users.id, a.admin.id));
    const response = await a.call(
      a.admin,
      'GET',
      `/api/v1/attendance/reports/events/export?${PERIOD}&flags=outside_location&format=csv`,
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toContain('attendance-events-');
    const [header, line, end] = response.body.replace('﻿', '').split('\r\n');
    expect(header?.startsWith('Employee no.,Name,Department,Attendance date,Time,')).toBe(true);
    expect(line).toContain(
      ',Rina Report,Operasional,2026-11-03,2026-11-03 07:55,Asia/Jakarta,In,Online,',
    );
    expect(line).toContain(String(FAR.latitude));
    expect(end).toBe('');
    const daily = await a.call(
      a.admin,
      'GET',
      `/api/v1/attendance/reports/daily/export?${PERIOD}&status=incomplete&format=csv`,
    );
    expect(daily.body).toContain('Incomplete');
  });

  it('refuses an export over 100,000 rows and without the permission', async () => {
    const count = vi
      .spyOn(app.get(AttendanceReportsService), 'count')
      .mockResolvedValueOnce(100_001);
    const tooLarge = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/reports/events/export?${PERIOD}&format=csv`,
    );
    count.mockRestore();
    expect(tooLarge.statusCode).toBe(422);
    expect(tooLarge.json()).toMatchObject({
      code: 'EXPORT_TOO_LARGE',
      rowCount: 100_001,
      maxRows: 100_000,
    });
    const forbidden = await a.call(
      people.rina,
      'GET',
      `/api/v1/attendance/reports/recap/export?${PERIOD}&format=csv`,
    );
    expect(problem(forbidden).code).toBe('FORBIDDEN');
  });
});

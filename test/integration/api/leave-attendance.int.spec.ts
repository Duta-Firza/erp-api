import { createHash, randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { LeaveDays } from '../../../src/attendance/leave/leave-days';
import {
  addDays,
  isoWeekdayOf,
  localDateOf,
  zonedInstant,
} from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import {
  attendanceDays,
  type LeaveDayPortion,
  type LeaveRequestStatus,
  leaveRequestDays,
  leaveRequests,
  leaveSettings,
  leaveTypes,
} from '../../../src/db/schema';
import { createApiTestApp, insertUserWithPassword, signIn } from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb, userContext } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';

/**
 * Leave and attendance (ATT-13). The API queues day jobs on a Redis database without a day worker,
 * so the tests compute days directly with a chosen "now".
 */
let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
let andi: Hired;
let budi: Hired;
let siti: Hired;
let rina: Hired;
let sickA: string;
let annualA: string;
let annualB: string;

const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };
const today = localDateOf('Asia/Jakarta', new Date());

/** The weekday (Monday to Friday) `back` weekdays before today. */
function pastWeekday(back: number): string {
  let date = today;
  let left = back;
  while (left > 0) {
    date = addDays(date, -1);
    if (isoWeekdayOf(date) <= 5) {
      left -= 1;
    }
  }
  return date;
}

/** The first weekday at least `days` days from today. */
function futureWeekday(days: number): string {
  let date = addDays(today, days);
  while (isoWeekdayOf(date) > 5) {
    date = addDays(date, 1);
  }
  return date;
}

async function typeId(company: CompanyFixture, code: string): Promise<string> {
  return asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, async (tx) => {
      const [row] = await tx
        .select({ id: leaveTypes.id })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.companyId, company.companyId), eq(leaveTypes.code, code)));
      return row?.id ?? '';
    }),
  );
}

/** Stores a leave request with its days directly (for weekends, statuses and freed days). */
async function insertLeave(
  company: CompanyFixture,
  person: Hired,
  leaveTypeId: string,
  status: LeaveRequestStatus,
  days: readonly { date: string; portion: LeaveDayPortion; active?: boolean }[],
): Promise<string> {
  const dates = days.map((day) => day.date).sort();
  const total = days.reduce((sum, day) => sum + (day.portion === 'full' ? 1 : 0.5), 0);
  return asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, async (tx) => {
      const [request] = await tx
        .insert(leaveRequests)
        .values({
          companyId: company.companyId,
          employeeId: person.employeeId,
          leaveTypeId,
          startDate: dates[0] ?? today,
          endDate: dates.at(-1) ?? today,
          halfDayPart:
            days.length === 1 && days[0]?.portion !== 'full' ? (days[0]?.portion ?? null) : null,
          daysCount: total,
          reason: 'Uji coba cuti',
          status,
          origin: 'hr',
          cancelKind: status === 'cancelled' ? 'hr' : null,
          idempotencyKey: randomUUID(),
          requestHash: createHash('sha256').update(randomUUID()).digest(),
        })
        .returning({ id: leaveRequests.id });
      const id = request?.id ?? '';
      await tx.insert(leaveRequestDays).values(
        days.map((day) => ({
          companyId: company.companyId,
          leaveRequestId: id,
          employeeId: person.employeeId,
          date: day.date,
          portion: day.portion,
          amount: day.portion === 'full' ? 1 : 0.5,
          periodStart: `${day.date.slice(0, 4)}-01-01`,
          active: day.active ?? (status === 'approved' || status === 'pending'),
          freedReason: day.active === false && status === 'approved' ? ('recount' as const) : null,
        })),
      );
      return id;
    }),
  );
}

function compute(person: Hired, date: string, now: Date = new Date(), company = a) {
  return asSystem(() =>
    app.get(AttendanceDaysService).compute(company.companyId, person.employeeId, date, { now }),
  );
}

function rowOf(person: Hired, date: string) {
  return asSystem(async () => {
    const [row] = await testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(attendanceDays)
        .where(
          and(eq(attendanceDays.employeeId, person.employeeId), eq(attendanceDays.localDate, date)),
        ),
    );
    return row;
  });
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
  for (const company of [a, b]) {
    const policy = await company.call(company.admin, 'PATCH', '/api/v1/attendance-policy', {
      clockInEarlyMinutes: null,
      attendanceStartDate: addDays(today, -40),
    });
    expect(policy.statusCode, policy.body).toBe(200);
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .update(leaveSettings)
          .set({ leaveStartDate: addDays(today, -200) })
          .where(eq(leaveSettings.companyId, company.companyId)),
      ),
    );
  }
  andi = await hireEmployee(app, testDb, a, { fullName: 'Andi Atasan', joinDate: '2024-01-08' });
  const report = (fullName: string) =>
    hireEmployee(app, testDb, a, {
      fullName,
      joinDate: '2024-01-08',
      managerEmployeeId: andi.employeeId,
    });
  budi = await report('Budi Cuti');
  siti = await report('Siti Setengah');
  rina = await hireEmployee(app, testDb, b, { fullName: 'Rina Lain', joinDate: '2024-01-08' });
  sickA = await typeId(a, 'SICK');
  annualA = await typeId(a, 'ANNUAL');
  annualB = await typeId(b, 'ANNUAL');
}, 120_000);

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

describe('approved leave in the daily computation (ATT-13)', () => {
  it('turns a past absent day into on_leave on approval, and back on cancellation', async () => {
    const date = pastWeekday(2);
    expect((await compute(budi, date))?.status).toBe('absent');

    const created = await a.call(
      budi,
      'POST',
      '/api/v1/leave-requests',
      { leaveTypeId: sickA, startDate: date, endDate: date, reason: 'Demam tinggi' },
      { 'idempotency-key': randomUUID() },
    );
    expect(created.statusCode, created.body).toBe(201);
    const request = created.json<{ id: string; approval: { id: string } }>();
    // Pending leave never changes attendance.
    expect(await compute(budi, date)).toMatchObject({ status: 'absent', leaveRequestId: null });

    const approved = await a.call(
      andi,
      'POST',
      `/api/v1/approvals/${request.approval.id}/approve`,
      {
        step: 1,
      },
    );
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await compute(budi, date)).toMatchObject({
      status: 'on_leave',
      expected: false,
      leaveRequestId: request.id,
      leavePortion: 'full',
      lateMinutes: 0,
    });
    const detail = await a.call(budi, 'GET', `/api/v1/me/attendance/days/${date}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      day: {
        status: 'on_leave',
        expected: false,
        leave: { requestId: request.id, leaveTypeName: 'Sakit', portion: 'full' },
      },
    });

    const cancellation = await a.call(
      budi,
      'POST',
      `/api/v1/leave-requests/${request.id}/cancellations`,
      { reason: 'Ternyata masuk kerja' },
      { 'idempotency-key': randomUUID() },
    );
    expect(cancellation.statusCode, cancellation.body).toBe(201);
    const instance = cancellation.json<{ approval: { id: string } }>().approval.id;
    const cancelled = await a.call(andi, 'POST', `/api/v1/approvals/${instance}/approve`, {
      step: 1,
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(await compute(budi, date)).toMatchObject({
      status: 'absent',
      expected: true,
      leaveRequestId: null,
      leavePortion: null,
    });
    const after = await a.call(budi, 'GET', `/api/v1/me/attendance/days/${date}`);
    expect(after.json()).toMatchObject({ day: { status: 'absent', leave: null } });
  });

  it("makes today's row on_leave in the hourly run, and shows it on Today and in the team", async () => {
    const id = await insertLeave(a, budi, annualA, 'approved', [{ date: today, portion: 'full' }]);
    await asSystem(() => app.get(AttendanceDaysService).tick(a.companyId, new Date()));
    expect(await rowOf(budi, today)).toMatchObject({
      status: 'on_leave',
      expected: false,
      leaveRequestId: id,
      leavePortion: 'full',
    });
    // Once the day is over it stays on leave: it never becomes absent.
    const tomorrowMorning = zonedInstant(addDays(today, 1), 60, 'Asia/Jakarta');
    expect((await compute(budi, today, tomorrowMorning))?.status).toBe('on_leave');

    const card = await a.call(budi, 'GET', '/api/v1/me/attendance/today');
    expect(card.statusCode, card.body).toBe(200);
    expect(card.json()).toMatchObject({
      localDate: today,
      expectedToWork: false,
      leave: { requestId: id, leaveTypeName: 'Cuti tahunan', portion: 'full' },
    });

    const team = await a.call(andi, 'GET', `/api/v1/attendance/team?date=${today}`);
    expect(team.statusCode, team.body).toBe(200);
    const body = team.json<{
      counts: Record<string, number>;
      people: { employee: { fullName: string }; status: string | null; leave: unknown }[];
    }>();
    const person = body.people.find((item) => item.employee.fullName === 'Budi Cuti');
    expect(person).toMatchObject({
      status: 'on_leave',
      leave: { requestId: id, leaveTypeName: 'Cuti tahunan', portion: 'full' },
    });
    expect(body.counts.onLeave).toBe(1);
    expect(
      (await a.call(andi, 'GET', `/api/v1/attendance/team?date=${today}&status=onLeave`)).json<{
        people: unknown[];
      }>().people,
    ).toHaveLength(1);
  });

  it('counts half days in the month summary and the recap, and plans future leave', async () => {
    const full = pastWeekday(5);
    const morning = pastWeekday(4);
    const afternoon = pastWeekday(3);
    const future = futureWeekday(10);
    const fullId = await insertLeave(a, siti, annualA, 'approved', [
      { date: full, portion: 'full' },
    ]);
    await insertLeave(a, siti, annualA, 'approved', [{ date: morning, portion: 'first_half' }]);
    await insertLeave(a, siti, annualA, 'approved', [{ date: afternoon, portion: 'second_half' }]);
    const futureId = await insertLeave(a, siti, annualA, 'approved', [
      { date: future, portion: 'full' },
    ]);
    const clock = (kind: 'in' | 'out', date: string, minutes: number) => {
      const instant = zonedInstant(date, minutes, 'Asia/Jakarta');
      return runWithContext(userContext(siti.userId), () =>
        app
          .get(ClockService)
          .record(
            a.companyId,
            randomUUID(),
            { kind, location: NEAR_HQ, deviceTime: instant.toISOString() },
            instant,
          ),
      );
    };
    expect(
      (await a.call(siti, 'POST', '/api/v1/attendance/consent', { version: 1 })).statusCode,
    ).toBe(204);
    // The morning leave: in at 12:45 (midpoint 12:30 of 08:00–17:00), out at 17:00.
    await clock('in', morning, 12 * 60 + 45);
    await clock('out', morning, 17 * 60);
    for (const date of [full, morning, afternoon]) {
      await compute(siti, date);
    }
    expect(await rowOf(siti, morning)).toMatchObject({
      status: 'present',
      expected: true,
      lateMinutes: 15,
      leavePortion: 'first_half',
    });
    expect(await rowOf(siti, afternoon)).toMatchObject({
      status: 'absent',
      leavePortion: 'second_half',
    });

    const from = full;
    const recap = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/reports/recap?from=${from}&to=${afternoon}&q=Siti`,
    );
    expect(recap.statusCode, recap.body).toBe(200);
    const recapRows = recap.json<{ data: Record<string, unknown>[] }>().data;
    expect(recapRows[0]).toMatchObject({ onLeaveDays: 2, expectedDays: 1, absentDays: 0.5 });
    const daily = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/reports/daily?from=${full}&to=${full}&q=Siti`,
    );
    expect(daily.json<{ data: unknown[] }>().data).toMatchObject([
      {
        status: 'on_leave',
        leave: { requestId: fullId, leaveTypeName: 'Cuti tahunan', portion: 'full' },
      },
    ]);

    const month = await a.call(
      siti,
      'GET',
      `/api/v1/me/attendance/days?month=${future.slice(0, 7)}`,
    );
    expect(month.statusCode, month.body).toBe(200);
    const planned = month
      .json<{ days: { date: string }[] }>()
      .days.find((day) => day.date === future);
    expect(planned).toMatchObject({
      status: 'on_leave',
      expected: false,
      leave: { requestId: futureId, portion: 'full' },
    });
    const thisMonth = await a.call(
      siti,
      'GET',
      `/api/v1/me/attendance/days?month=${morning.slice(0, 7)}`,
    );
    const expectedLeave = [full, morning, afternoon]
      .filter((date) => date.slice(0, 7) === morning.slice(0, 7))
      .reduce((sum, date) => sum + (date === full ? 1 : 0.5), 0);
    expect(thisMonth.json<{ summary: { onLeaveDays: number } }>().summary.onLeaveDays).toBe(
      expectedLeave,
    );
    const employeeView = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/employees/${siti.employeeId}/days/${afternoon}`,
    );
    expect(employeeView.json()).toMatchObject({
      day: { status: 'absent', leave: { portion: 'second_half' } },
    });
  });
});

describe('the LeaveDays port (ATT-13)', () => {
  it('returns the active days of approved requests only', async () => {
    const start = futureWeekday(30);
    const day = (offset: number) => addDays(start, offset);
    const approved = await insertLeave(a, andi, annualA, 'approved', [
      { date: day(0), portion: 'full' },
      { date: day(1), portion: 'full', active: false },
    ]);
    const half = await insertLeave(a, andi, sickA, 'approved', [
      { date: day(2), portion: 'second_half' },
    ]);
    await insertLeave(a, andi, annualA, 'pending', [{ date: day(3), portion: 'full' }]);
    await insertLeave(a, andi, annualA, 'cancelled', [{ date: day(4), portion: 'full' }]);
    await insertLeave(a, andi, annualA, 'rejected', [{ date: day(5), portion: 'full' }]);
    const entries = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, () =>
        app.get(LeaveDays).approvedDays({
          companyId: a.companyId,
          employeeIds: [andi.employeeId],
          from: day(0),
          to: day(5),
        }),
      ),
    );
    expect(entries).toEqual([
      {
        employeeId: andi.employeeId,
        date: day(0),
        portion: 'full',
        leaveRequestId: approved,
        leaveTypeName: 'Cuti tahunan',
        leaveTypeColor: expect.any(String),
      },
      {
        employeeId: andi.employeeId,
        date: day(2),
        portion: 'second_half',
        leaveRequestId: half,
        leaveTypeName: 'Sakit',
        leaveTypeColor: 'red',
      },
    ]);
  });

  it("never lets company B's leave reach company A's days", async () => {
    const date = pastWeekday(6);
    await insertLeave(b, rina, annualB, 'approved', [{ date, portion: 'full' }]);
    const fromA = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, () =>
        app.get(LeaveDays).approvedDays({
          companyId: a.companyId,
          employeeIds: [rina.employeeId, budi.employeeId],
          from: date,
          to: date,
        }),
      ),
    );
    expect(fromA).toEqual([]);
    expect(await compute(budi, date)).toMatchObject({ status: 'absent', leaveRequestId: null });
    expect(await compute(rina, date, new Date(), b)).toMatchObject({
      status: 'on_leave',
      leavePortion: 'full',
    });
  });
});

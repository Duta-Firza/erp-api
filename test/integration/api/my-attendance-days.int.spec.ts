import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { addDays, localDateOf, zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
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

const URL = '/api/v1/me/attendance/days';
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
let person: Hired;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

function at(date: string, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number);
  return zonedInstant(date, (hours ?? 0) * 60 + (minutes ?? 0), 'Asia/Jakarta');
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
  await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
    attendanceStartDate: '2026-11-02',
  });
  person = await hireEmployee(app, testDb, a, { joinDate: '2026-11-02' });
  await a.call(person, 'POST', '/api/v1/attendance/consent', { version: 1 });
  const clock = app.get(ClockService);
  for (const [kind, instant] of [
    ['in', at('2026-11-16', '08:20')],
    ['out', at('2026-11-16', '17:00')],
  ] as const) {
    await runWithContext(userContext(person.userId), () =>
      clock.record(
        a.companyId,
        randomUUID(),
        {
          kind,
          location: NEAR_HQ,
          note: kind === 'in' ? 'Macet' : null,
          deviceTime: instant.toISOString(),
        },
        instant,
      ),
    );
  }
  await asSystem(() =>
    app
      .get(AttendanceDaysService)
      .computeRange(a.companyId, [person.employeeId], '2026-11-01', '2026-11-30'),
  );
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

interface Day {
  date: string;
  status: string | null;
  expected: boolean;
  workingDay: boolean;
  holiday: { name: string } | null;
  workedMinutes: number;
  lateMinutes: number;
}

describe('GET /api/v1/me/attendance/days', () => {
  it('returns the month from the start date, with the summary of the computed days', async () => {
    const response = await a.call(person, 'GET', `${URL}?month=2026-11`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<{
      month: string;
      timezone: string;
      attendanceStartDate: string;
      employment: { joinDate: string };
      summary: Record<string, number>;
      days: Day[];
    }>();
    expect(body).toMatchObject({
      month: '2026-11',
      timezone: 'Asia/Jakarta',
      attendanceStartDate: '2026-11-02',
      employment: { joinDate: '2026-11-02', endDate: null },
    });
    expect(body.days[0]?.date).toBe('2026-11-02');
    expect(body.days).toHaveLength(29);
    expect(body.days.find((day) => day.date === '2026-11-16')).toMatchObject({
      status: 'present',
      expected: true,
      lateMinutes: 20,
      workedMinutes: 460,
    });
    expect(body.days.find((day) => day.date === '2026-11-15')).toMatchObject({
      status: 'day_off',
      workingDay: false,
    });
    // November 2026 has 21 working days from the 2nd; one was worked.
    expect(body.summary).toEqual({
      presentDays: 1,
      lateDays: 1,
      lateMinutes: 20,
      earlyOutDays: 0,
      absentDays: 20,
      incompleteDays: 0,
      workedMinutes: 460,
      holidayDays: 0,
      onLeaveDays: 0,
    });
  });

  it('plans future days without a status, holidays included', async () => {
    const today = localDateOf('Asia/Jakarta', new Date());
    const nextMonth = addDays(`${today.slice(0, 7)}-28`, 7).slice(0, 7);
    await a.call(a.admin, 'POST', '/api/v1/holidays', {
      name: 'Libur depan',
      startDate: `${nextMonth}-10`,
    });
    const body = (await a.call(person, 'GET', `${URL}?month=${nextMonth}`)).json<{
      days: Day[];
      summary: Record<string, number>;
    }>();
    expect(body.days.every((day) => day.status === null)).toBe(true);
    expect(body.days.find((day) => day.date === `${nextMonth}-10`)).toMatchObject({
      holiday: { name: 'Libur depan' },
      expected: false,
    });
    expect(body.summary.presentDays).toBe(0);
    const current = await a.call(person, 'GET', URL);
    expect(current.json<{ month: string }>().month).toBe(today.slice(0, 7));
  });

  it('refuses members without an employment and malformed months', async () => {
    expect(problem(await a.call(a.hr, 'GET', URL)).code).toBe('NOT_AN_EMPLOYEE');
    expect(problem(await a.call(person, 'GET', `${URL}?month=2026-13`)).code).toBe(
      'VALIDATION_FAILED',
    );
    expect(problem(await b.call(person, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
  });
});

describe('GET /api/v1/me/attendance/days/{date}', () => {
  it('returns the day with its own events and coordinates', async () => {
    const response = await a.call(person, 'GET', `${URL}/2026-11-16`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<{
      day: Day & { schedule: { day: { start: string } } };
      events: { kind: string; note: string | null; location: { latitude: number } | null }[];
    }>();
    expect(body.day).toMatchObject({ status: 'present', schedule: { day: { start: '08:00' } } });
    expect(body.events.map((event) => [event.kind, event.note, event.location?.latitude])).toEqual([
      ['in', 'Macet', NEAR_HQ.latitude],
      ['out', null, NEAR_HQ.latitude],
    ]);
  });

  it('builds a day without a row, and refuses dates outside the employment', async () => {
    const future = addDays(localDateOf('Asia/Jakarta', new Date()), 30);
    const planned = await a.call(person, 'GET', `${URL}/${future}`);
    expect(planned.json<{ day: Day; events: unknown[] }>()).toMatchObject({
      day: { status: null },
      events: [],
    });
    expect((await a.call(person, 'GET', `${URL}/2026-11-01`)).statusCode).toBe(404);
    expect(problem(await a.call(person, 'GET', `${URL}/not-a-date`)).code).toBe(
      'VALIDATION_FAILED',
    );
  });
});

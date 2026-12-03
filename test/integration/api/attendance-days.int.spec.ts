import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { localDateOf, zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { MIGRATIONS_FOLDER } from '../../../src/db/migrator';
import { attendanceDays, attendancePolicies, auditLogs, employees } from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantGroupRole,
  insertUser,
  type TestDb,
  userContext,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { withClient } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';
import { waitFor } from '../../support/wait';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';

const REDIS_DB = 12;
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let worker: INestApplicationContext;
let testDb: TestDb;
let superAdminToken: string;
let a: CompanyFixture;
let hqId: string;

beforeAll(async () => {
  // Own database and Redis database: a real worker computes the days the triggers queue.
  database = await createIsolatedDatabase();
  const env = { REDIS_URL: redisUrlWithDb(REDIS_DB) };
  app = await createApiTestApp({ databaseUrl: database.appUrl, env });
  worker = await startTestWorker(REDIS_DB, { DATABASE_URL: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdminToken = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, superAdminToken);
  hqId = (
    await a.call(a.admin, 'POST', '/api/v1/work-locations', {
      name: 'Kantor Pusat',
      code: 'HQ',
      ...HQ,
    })
  ).json<{ id: string }>().id;
  const policy = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
    attendanceStartDate: '2026-11-01',
  });
  expect(policy.statusCode, policy.body).toBe(200);
});

afterAll(async () => {
  await worker?.close();
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

/** A local instant in Jakarta. */
function at(date: string, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number);
  return zonedInstant(date, (hours ?? 0) * 60 + (minutes ?? 0), 'Asia/Jakarta');
}

async function employee(payload: Record<string, unknown> = {}): Promise<Hired> {
  const hired = await hireEmployee(app, testDb, a, {
    workLocationId: hqId,
    joinDate: '2026-01-05',
    ...payload,
  });
  expect(
    (await a.call(hired, 'POST', '/api/v1/attendance/consent', { version: 1 })).statusCode,
  ).toBe(204);
  return hired;
}

/** Records a clock event as the employee at a chosen instant (the ATT-04 service). */
function clock(person: Hired, kind: 'in' | 'out', instant: Date) {
  return runWithContext(userContext(person.userId), () =>
    app
      .get(ClockService)
      .record(
        a.companyId,
        randomUUID(),
        { kind, location: NEAR_HQ, deviceTime: instant.toISOString() },
        instant,
      ),
  );
}

function days() {
  const service = app.get(AttendanceDaysService);
  return {
    compute: (person: Hired, date: string, now: Date, refreshSchedule = false) =>
      asSystem(() =>
        service.compute(a.companyId, person.employeeId, date, { now, refreshSchedule }),
      ),
    tick: (now: Date) => asSystem(() => service.tick(a.companyId, now)),
  };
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

function waitForRow(
  person: Hired,
  date: string,
  ready: (row: Awaited<ReturnType<typeof rowOf>>) => boolean,
  what: string,
) {
  return waitFor(
    async () => {
      const row = await rowOf(person, date);
      return ready(row) ? (row ?? null) : undefined;
    },
    { what, timeoutMs: 20_000 },
  );
}

describe('the day computation', () => {
  it('computes a day from its events, the schedule and the time, idempotently', async () => {
    const person = await employee();
    await clock(person, 'in', at('2026-11-16', '08:05'));
    await clock(person, 'out', at('2026-11-16', '17:30'));
    const row = await days().compute(person, '2026-11-16', at('2026-11-16', '18:00'));
    expect(row).toMatchObject({
      status: 'present',
      expected: true,
      timezone: 'Asia/Jakarta',
      presenceMinutes: 565,
      workedMinutes: 505,
      lateMinutes: 5,
      earlyOutMinutes: 0,
      eventCount: 2,
      flags: [],
      scheduleSnapshot: {
        type: 'fixed',
        breakMinutes: 60,
        day: { working: true, start: '08:00', end: '17:00' },
      },
    });
    const again = await days().compute(person, '2026-11-16', at('2026-11-16', '18:00'));
    const { computedAt: _a, ...first } = row ?? {};
    const { computedAt: _b, ...second } = again ?? {};
    expect(second).toEqual(first);

    // Before the start date, a day without events gets no row.
    expect(await days().compute(person, '2026-10-26', at('2026-11-16', '18:00'))).toBeNull();
    expect(await rowOf(person, '2026-10-26')).toBeUndefined();
  });

  it('creates pending rows hourly and closes them as absent after local midnight', async () => {
    const person = await employee();
    await days().tick(at('2026-11-17', '09:00'));
    expect(await rowOf(person, '2026-11-17')).toMatchObject({ status: 'pending', expected: true });
    await days().tick(at('2026-11-18', '00:30'));
    expect(await rowOf(person, '2026-11-17')).toMatchObject({ status: 'absent' });
    expect(await rowOf(person, '2026-11-18')).toMatchObject({ status: 'pending' });

    // An open clock-in becomes incomplete once maxShiftHours have passed.
    await clock(person, 'in', at('2026-11-18', '08:00'));
    await days().compute(person, '2026-11-18', at('2026-11-18', '09:00'));
    expect(await rowOf(person, '2026-11-18')).toMatchObject({ status: 'open' });
    await days().tick(at('2026-11-19', '01:00'));
    expect(await rowOf(person, '2026-11-18')).toMatchObject({ status: 'incomplete' });
  });

  it('keeps the schedule snapshot of a past day, and resolves it again for assignment changes', async () => {
    const person = await employee();
    await days().compute(person, '2026-11-24', at('2026-11-25', '09:00'));
    const schedules = await a.call(a.hr, 'GET', '/api/v1/work-schedules');
    const reguler = schedules
      .json<{ data: { id: string; isDefault: boolean }[] }>()
      .data.find((item) => item.isDefault);
    const week = Object.fromEntries(
      ['1', '2', '3', '4', '5', '6', '7'].map((key) => [
        key,
        Number(key) <= 5 ? { working: true, start: '07:00', end: '16:00' } : { working: false },
      ]),
    );
    expect(
      (await a.call(a.hr, 'PATCH', `/api/v1/work-schedules/${reguler?.id}`, { days: week }))
        .statusCode,
    ).toBe(200);
    await days().compute(person, '2026-11-24', at('2026-11-25', '09:00'));
    expect((await rowOf(person, '2026-11-24'))?.scheduleSnapshot?.day.start).toBe('08:00');
    await days().compute(person, '2026-11-24', at('2026-11-25', '09:00'), true);
    expect((await rowOf(person, '2026-11-24'))?.scheduleSnapshot?.day.start).toBe('07:00');
  });
});

describe('triggers (through the worker)', () => {
  it('computes the day of a clock event once it commits', async () => {
    const person = await employee();
    const response = await a.call(
      person,
      'POST',
      '/api/v1/attendance/events',
      { kind: 'in', location: NEAR_HQ, deviceTime: new Date().toISOString() },
      { 'idempotency-key': randomUUID() },
    );
    expect(response.statusCode, response.body).toBe(201);
    const today = localDateOf('Asia/Jakarta', new Date());
    const row = await waitForRow(person, today, (item) => item?.status === 'open', 'an open day');
    expect(row).toMatchObject({ eventCount: 1 });
  });

  it('recomputes a past date when a holiday is added, archived or its observance changes', async () => {
    const person = await employee();
    // Thursday 2026-11-19, a working day: absent without events.
    await days().compute(person, '2026-11-19', new Date());
    expect((await rowOf(person, '2026-11-19'))?.status).toBe('absent');
    const created = await a.call(a.admin, 'POST', '/api/v1/holidays', {
      name: 'Hari jadi',
      startDate: '2026-11-19',
    });
    const holidayId = created.json<{ data: { id: string }[] }>().data[0]?.id;
    await waitForRow(person, '2026-11-19', (row) => row?.status === 'holiday', 'a holiday');
    await a.call(a.admin, 'POST', `/api/v1/holidays/${holidayId}/archive`);
    await waitForRow(person, '2026-11-19', (row) => row?.status === 'absent', 'absent again');
  });

  it('resolves the schedule again from a past assignment, to today', async () => {
    const person = await employee();
    await days().compute(person, '2026-11-25', new Date());
    const flexible = await a.call(a.hr, 'POST', '/api/v1/work-schedules', {
      code: `FLEX-${randomUUID().slice(0, 6)}`,
      name: 'Fleksibel',
      type: 'flexible',
      days: Object.fromEntries(
        ['1', '2', '3', '4', '5', '6', '7'].map((key) => [
          key,
          Number(key) <= 5 ? { working: true, requiredMinutes: 480 } : { working: false },
        ]),
      ),
    });
    const scheduleId = flexible.json<{ id: string }>().id;
    const assigned = await a.call(
      a.hr,
      'POST',
      `/api/v1/work-schedules/${scheduleId}/assignments`,
      {
        employeeIds: [person.employeeId],
        effectiveFrom: '2026-11-25',
      },
    );
    expect(assigned.json()).toMatchObject({ assigned: [person.employeeId] });
    const row = await waitForRow(
      person,
      '2026-11-25',
      (item) => item?.scheduleId === scheduleId,
      'the flexible schedule',
    );
    expect(row?.scheduleSnapshot?.type).toBe('flexible');
  });

  it('drops the days after an employment ends', async () => {
    const person = await employee({ joinDate: '2026-11-02' });
    await days().compute(person, '2026-11-16', new Date());
    await days().compute(person, '2026-11-17', new Date());
    const ended = await a.call(a.hr, 'POST', `/api/v1/employees/${person.employeeId}/end`, {
      endDate: '2026-11-16',
      endReason: 'resigned',
    });
    expect(ended.statusCode, ended.body).toBe(200);
    await waitForRow(person, '2026-11-17', (row) => row === undefined, 'the row removed');
    expect(await rowOf(person, '2026-11-16')).toBeDefined();
  });

  it('adds the days when the start date moves earlier', async () => {
    const person = await employee();
    expect(await rowOf(person, '2026-10-26')).toBeUndefined();
    const moved = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
      attendanceStartDate: '2026-10-26',
    });
    expect(moved.json()).toMatchObject({ attendanceStartDate: '2026-10-26' });
    await waitForRow(person, '2026-10-26', (row) => row?.status === 'absent', 'an absent day');
    const audit = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'attendance_policy'), eq(auditLogs.action, 'update')))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(audit.at(-1)?.changes).toMatchObject({
      attendanceStartDate: { from: '2026-11-01', to: '2026-10-26' },
    });
  });
});

describe('POST /api/v1/attendance/days/recompute', () => {
  it('queues the employees and range, audited, for Company and HR Admins only', async () => {
    const person = await employee();
    const response = await a.call(a.hr, 'POST', '/api/v1/attendance/days/recompute', {
      employeeIds: [person.employeeId],
      from: '2026-11-09',
      to: '2026-11-13',
    });
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json()).toEqual({ from: '2026-11-09', to: '2026-11-13', employeeCount: 1 });
    await waitForRow(person, '2026-11-13', (row) => row?.status === 'absent', 'a recomputed day');
    const all = await a.call(a.admin, 'POST', '/api/v1/attendance/days/recompute', {
      from: '2026-11-09',
      to: '2026-11-09',
    });
    expect(all.json<{ employeeCount: number }>().employeeCount).toBeGreaterThan(1);
    const audit = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.entityType, 'attendance_day'))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(audit[0]).toMatchObject({
      action: 'recompute',
      actorUserId: a.hr.id,
      metadata: { from: '2026-11-09', to: '2026-11-13', employeeCount: 1 },
    });

    const tooLong = await a.call(a.hr, 'POST', '/api/v1/attendance/days/recompute', {
      from: '2026-08-01',
      to: '2026-11-02',
    });
    expect(problem(tooLong)).toMatchObject({
      code: 'DATE_RANGE_TOO_LONG',
      errors: [{ path: 'to' }],
    });
    const backwards = await a.call(a.hr, 'POST', '/api/v1/attendance/days/recompute', {
      from: '2026-11-02',
      to: '2026-11-01',
    });
    expect(problem(backwards).code).toBe('DATE_RANGE_INVALID');
    const unknown = await a.call(a.hr, 'POST', '/api/v1/attendance/days/recompute', {
      employeeIds: [randomUUID()],
      from: '2026-11-02',
      to: '2026-11-02',
    });
    expect(problem(unknown).code).toBe('EMPLOYEE_NOT_FOUND');
    const asEmployee = await a.call(person, 'POST', '/api/v1/attendance/days/recompute', {
      from: '2026-11-02',
      to: '2026-11-02',
    });
    expect(problem(asEmployee).code).toBe('FORBIDDEN');
  });
});

describe('the attendance start date', () => {
  it('starts on the local creation date, and refuses a future date', async () => {
    const company = await setUpCompanyViaApi(app, testDb, superAdminToken, {
      defaultTimezone: 'Asia/Jayapura',
    });
    const policy = await company.call(company.admin, 'GET', '/api/v1/attendance-policy');
    expect(policy.json()).toMatchObject({
      attendanceStartDate: localDateOf('Asia/Jayapura', new Date()),
    });
    const future = await company.call(company.admin, 'PATCH', '/api/v1/attendance-policy', {
      attendanceStartDate: '2099-01-01',
    });
    expect(problem(future)).toMatchObject({
      code: 'ATTENDANCE_START_DATE_INVALID',
      errors: [{ path: 'attendanceStartDate' }],
    });
  });

  it('is backfilled for existing companies with the migration date in their timezone', async () => {
    const company = await setUpCompanyViaApi(app, testDb, superAdminToken, {
      defaultTimezone: 'Asia/Makassar',
    });
    await company.call(company.admin, 'PATCH', '/api/v1/attendance-policy', {
      attendanceStartDate: '2026-01-01',
    });
    const migration = readFileSync(join(MIGRATIONS_FOLDER, '0039_attendance_days_rls.sql'), 'utf8');
    const backfill = migration.slice(
      migration.indexOf('DO $$'),
      migration.indexOf('--> statement-breakpoint'),
    );
    await withClient(database.ownerUrl, (owner) => owner.query(backfill));
    const [row] = await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .select({ date: attendancePolicies.attendanceStartDate })
          .from(attendancePolicies)
          .where(eq(attendancePolicies.companyId, company.companyId)),
      ),
    );
    expect(row?.date).toBe(localDateOf('Asia/Makassar', new Date()));
  });
});

describe('attendance_days (tenant table)', () => {
  it('isolates rows between companies', async () => {
    await expectTenantIsolation(testDb, attendanceDays, async (companyId, tx) => {
      const user = await insertUser(tx);
      const [employeeRow] = await tx
        .insert(employees)
        .values({
          companyId,
          userId: user.id,
          employeeNo: `E-${randomUUID().slice(0, 6)}`,
          employmentType: 'permanent',
          workArrangement: 'office',
          joinDate: '2026-01-05',
        })
        .returning({ id: employees.id });
      const [row] = await tx
        .insert(attendanceDays)
        .values({
          companyId,
          employeeId: employeeRow?.id ?? '',
          localDate: '2026-11-16',
          timezone: 'Asia/Jakarta',
          expected: true,
          status: 'absent',
        })
        .returning({ id: attendanceDays.id });
      return row?.id ?? '';
    });
  });
});

import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { dedupKey, LocationViewAudit } from '../../../src/attendance/team/location-view-audit';
import { AttendanceTimezone } from '../../../src/attendance/time/attendance-timezone';
import { localDateOf, zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import { auditLogs } from '../../../src/db/schema';
import { REDIS } from '../../../src/redis/redis.module';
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

const DATE = '2026-11-16';
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
let opsId: string;
const people = {} as Record<'andi' | 'siti' | 'budi' | 'dewi' | 'eko', Hired>;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

function at(time: string): Date {
  const [hours, minutes] = time.split(':').map(Number);
  return zonedInstant(DATE, (hours ?? 0) * 60 + (minutes ?? 0), 'Asia/Jakarta');
}

async function clock(person: Hired, kind: 'in' | 'out', time: string, location = NEAR_HQ) {
  const instant = at(time);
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

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  const token = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, token);
  b = await setUpCompanyViaApi(app, testDb, token);
  await a.call(a.admin, 'POST', '/api/v1/work-locations', { name: 'HQ', code: 'HQ', ...HQ });
  await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
    attendanceStartDate: '2026-11-02',
  });
  opsId = (
    await a.call(a.admin, 'POST', '/api/v1/departments', { name: 'Operasional', code: 'OPS' })
  ).json<{ id: string }>().id;
  const hire = (fullName: string, payload: Record<string, unknown> = {}) =>
    hireEmployee(app, testDb, a, { fullName, joinDate: '2026-01-05', ...payload });
  people.andi = await hire('Andi Team');
  people.siti = await hire('Siti Team', { managerEmployeeId: people.andi.employeeId });
  people.budi = await hire('Budi Team', { managerEmployeeId: people.siti.employeeId });
  people.dewi = await hire('Dewi Team', { managerEmployeeId: people.andi.employeeId });
  people.eko = await hire('Eko Team', { departmentId: opsId });
  for (const person of [people.siti, people.budi]) {
    await a.call(person, 'POST', '/api/v1/attendance/consent', { version: 1 });
  }
  await clock(people.siti, 'in', '08:20');
  await clock(people.siti, 'out', '17:00');
  await clock(people.budi, 'in', '07:55');
  await asSystem(() => app.get(AttendanceDaysService).computeRange(a.companyId, null, DATE, DATE));
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

interface Person {
  employee: { employeeId: string; fullName: string };
  status: string | null;
  lateMinutes: number;
  place: { nearestLocation: { code: string } | null } | null;
}

async function teamOf(who: Hired | { token: string }, query: string) {
  const response = await a.call(who, 'GET', `/api/v1/attendance/team?date=${DATE}${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{
    date: string;
    timezone: string;
    scope: string;
    counts: Record<string, number>;
    people: Person[];
  }>();
}

function locationAudits() {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'attendance_location'), eq(auditLogs.action, 'view')))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('GET /api/v1/attendance/team', () => {
  it('shows a manager their direct reports, and every level on request', async () => {
    const direct = await teamOf(people.andi, '');
    expect(direct.scope).toBe('direct');
    expect(direct).toMatchObject({ date: DATE, timezone: 'Asia/Jakarta' });
    expect(direct.people.map((person) => person.employee.fullName)).toEqual([
      'Dewi Team',
      'Siti Team',
    ]);
    expect(direct.people.find((person) => person.employee.fullName === 'Siti Team')).toMatchObject({
      status: 'present',
      lateMinutes: 20,
      place: { nearestLocation: { code: 'HQ' } },
    });
    expect(direct.counts).toEqual({
      present: 1,
      late: 1,
      pending: 0,
      absent: 1,
      incomplete: 0,
      off: 0,
      onLeave: 0,
    });

    const all = await teamOf(people.andi, '&scope=all');
    expect(all.people.map((person) => person.employee.fullName)).toEqual([
      'Budi Team',
      'Dewi Team',
      'Siti Team',
    ]);
    expect(all.counts.incomplete).toBe(1);
    expect((await teamOf(people.andi, '&scope=all&status=absent')).people).toHaveLength(1);
    expect(
      (await teamOf(people.andi, '&scope=all&q=budi')).people.map(
        (person) => person.employee.fullName,
      ),
    ).toEqual(['Budi Team']);
  });

  it('shows the whole company with attendance.record.read, and refuses it otherwise', async () => {
    const company = await teamOf(a.hr, '');
    expect(company.scope).toBe('company');
    expect(company.people).toHaveLength(5);
    expect(
      (await teamOf(a.hr, `&departmentId=${opsId}`)).people.map(
        (person) => person.employee.fullName,
      ),
    ).toEqual(['Eko Team']);
    const refused = await a.call(people.andi, 'GET', `/api/v1/attendance/team?scope=company`);
    expect(problem(refused).code).toBe('FORBIDDEN');
    expect((await teamOf(people.eko, '')).people).toEqual([]);
    expect(problem(await a.call(a.outsider, 'GET', '/api/v1/attendance/team')).code).toBe(
      'TENANT_FORBIDDEN',
    );
  });
});

describe('session-only access rules (OPS-05 permission review)', () => {
  it('refuses the company map to a manager without attendance.record.read', async () => {
    const refused = await a.call(people.andi, 'GET', '/api/v1/attendance/team/map?scope=company');
    expect(refused.statusCode).toBe(403);
    expect(problem(refused).code).toBe('FORBIDDEN');
    const own = await a.call(people.andi, 'GET', '/api/v1/attendance/team/map');
    expect(own.statusCode, own.body).toBe(200);
  });

  it("answers 404 for the day of a person outside the viewer's scope", async () => {
    const outside = await a.call(
      people.andi,
      'GET',
      `/api/v1/attendance/employees/${people.eko.employeeId}/days/${DATE}`,
    );
    expect(outside.statusCode).toBe(404);
    const otherCompany = await b.call(
      b.admin,
      'GET',
      `/api/v1/attendance/employees/${people.budi.employeeId}/days/${DATE}`,
    );
    expect(otherCompany.statusCode).toBe(404);
  });
});

describe('the team date and timezone', () => {
  it("defaults the date to today in the company's timezone, which it returns", async () => {
    const before = localDateOf('Asia/Jakarta', new Date());
    for (const path of ['team', 'team/map']) {
      const response = await a.call(a.hr, 'GET', `/api/v1/attendance/${path}`);
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json<{ date: string; timezone: string }>();
      expect(body.timezone).toBe('Asia/Jakarta');
      expect([before, localDateOf('Asia/Jakarta', new Date())]).toContain(body.date);
    }
  });
});

describe('GET /api/v1/attendance/team/map', () => {
  it("lists each person's latest event and audits others' coordinates once a day", async () => {
    const before = (await locationAudits()).length;
    const response = await a.call(
      people.andi,
      'GET',
      `/api/v1/attendance/team/map?date=${DATE}&scope=all`,
    );
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<{
      timezone: string;
      markers: { employee: { fullName: string }; event: { kind: string; latitude: number } }[];
      withoutLocation: unknown[];
      locations: { code: string }[];
    }>();
    expect(body.markers.map((marker) => [marker.employee.fullName, marker.event.kind])).toEqual([
      ['Budi Team', 'in'],
      ['Siti Team', 'out'],
    ]);
    expect(body.markers[0]?.event.latitude).toBe(NEAR_HQ.latitude);
    expect(body.locations.map((location) => location.code)).toEqual(['HQ']);
    expect(body.timezone).toBe('Asia/Jakarta');
    const audits = await locationAudits();
    expect(audits).toHaveLength(before + 1);
    expect(audits.at(-1)).toMatchObject({
      actorUserId: people.andi.userId,
      metadata: {
        view: 'map',
        date: DATE,
        employeeIds: expect.arrayContaining([people.budi.employeeId, people.siti.employeeId]),
      },
    });
    expect(JSON.stringify(audits.at(-1))).not.toContain('106.84');
    await a.call(people.andi, 'GET', `/api/v1/attendance/team/map?date=${DATE}&scope=all`);
    expect(await locationAudits()).toHaveLength(before + 1);
  });
});

describe('member days', () => {
  it('opens the month and day of a person in scope, and 404 outside it', async () => {
    const month = await a.call(
      people.andi,
      'GET',
      `/api/v1/attendance/employees/${people.budi.employeeId}/days?month=2026-11`,
    );
    expect(month.statusCode, month.body).toBe(200);
    expect(month.json<{ days: { date: string; status: string | null }[] }>().days).toContainEqual(
      expect.objectContaining({ date: DATE, status: 'incomplete' }),
    );
    const outside = await a.call(
      people.andi,
      'GET',
      `/api/v1/attendance/employees/${people.eko.employeeId}/days?month=2026-11`,
    );
    expect(outside.statusCode).toBe(404);
    const byHr = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/employees/${people.eko.employeeId}/days/${DATE}`,
    );
    expect(byHr.statusCode).toBe(200);
    const other = await b.call(
      b.admin,
      'GET',
      `/api/v1/attendance/employees/${people.budi.employeeId}/days?month=2026-11`,
    );
    expect(other.statusCode).toBe(404);
  });

  it("audits the day detail with another person's coordinates, once a day", async () => {
    const before = (await locationAudits()).length;
    const url = `/api/v1/attendance/employees/${people.siti.employeeId}/days/${DATE}`;
    const day = await a.call(a.hr, 'GET', url);
    expect(day.statusCode, day.body).toBe(200);
    expect(
      day.json<{ events: { location: { latitude: number } | null }[] }>().events[0]?.location
        ?.latitude,
    ).toBe(NEAR_HQ.latitude);
    await a.call(a.hr, 'GET', url);
    const audits = await locationAudits();
    expect(audits).toHaveLength(before + 1);
    expect(audits.at(-1)).toMatchObject({
      actorUserId: a.hr.id,
      entityId: people.siti.employeeId,
      metadata: { view: 'day', date: DATE, employeeIds: [people.siti.employeeId] },
    });
    // Own days and days without coordinates are not location views.
    await a.call(people.siti, 'GET', url);
    await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/employees/${people.dewi.employeeId}/days/${DATE}`,
    );
    expect(await locationAudits()).toHaveLength(before + 1);
  });
});

describe('the location audit deduplication', () => {
  it('writes no key when the request rolls back, so the next view is audited', async () => {
    const audit = app.get(LocationViewAudit);
    const db = app.get(DbContext);
    const redis = app.get<Redis>(REDIS);
    const date = '2026-11-18';
    const today = await app.get(AttendanceTimezone).companyToday(a.companyId);
    const dayKey = dedupKey(`${a.hr.id}:${people.budi.employeeId}:${date}`);
    const reportKey = dedupKey(`${a.hr.id}:report:${a.companyId}:${today}`);
    const asHr = <T>(fn: () => Promise<T>) =>
      runWithContext(userContext(a.hr.id), () => db.withTenant(a.companyId, fn));
    const before = (await locationAudits()).length;

    await expect(
      asHr(async () => {
        await audit.record(a.companyId, [people.budi.employeeId], date, 'day');
        await audit.recordReport(a.companyId, [people.budi.employeeId], { from: date, to: date });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await redis.exists(dayKey, reportKey)).toBe(0);
    expect(await locationAudits()).toHaveLength(before);

    await asHr(async () => {
      await audit.record(a.companyId, [people.budi.employeeId], date, 'day');
      await audit.recordReport(a.companyId, [people.budi.employeeId], { from: date, to: date });
    });
    expect(await redis.exists(dayKey, reportKey)).toBe(2);
    expect(await locationAudits()).toHaveLength(before + 2);
    await asHr(async () => {
      await audit.record(a.companyId, [people.budi.employeeId], date, 'day');
      await audit.recordReport(a.companyId, [people.budi.employeeId], { from: date, to: date });
    });
    expect(await locationAudits()).toHaveLength(before + 2);
  });
});

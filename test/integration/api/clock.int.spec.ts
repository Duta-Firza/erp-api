import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { GeocodingService } from '../../../src/attendance/geocoding/geocoding.service';
import { AttendanceProcessor } from '../../../src/attendance/jobs/attendance.processor';
import { LocationAnonymizer } from '../../../src/attendance/jobs/location-anonymizer';
import { AttendancePolicyService } from '../../../src/attendance/policy/attendance-policy.service';
import { ClockOutReminders } from '../../../src/attendance/reminders/clock-out-reminders';
import { localDateOf } from '../../../src/attendance/time/local-time';
import { runWithContext, systemContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import { attendanceEvents, auditLogs } from '../../../src/db/schema';
import { UsersService } from '../../../src/iam/users/users.service';
import { CompaniesService } from '../../../src/org/companies/companies.service';
import { WorkLocationsService } from '../../../src/org/work-locations/work-locations.service';
import { EmployeeReader } from '../../../src/people/employees/employee-reader';
import { EmailService } from '../../../src/platform/email/email.service';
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

const EVENTS = '/api/v1/attendance/events';
const TODAY = '/api/v1/me/attendance/today';
const CONSENT = '/api/v1/attendance/consent';
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 12 };
const FAR = { latitude: -6.175392, longitude: 106.827153, accuracyM: 15 };

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superAdmin: { id: string; token: string };
let a: CompanyFixture;
let hqId: string;

beforeAll(async () => {
  // Own database: the anonymization run handles every company of a timezone.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdmin = { id: admin.id, token: await signIn(app, admin.email) };
  a = await setUpCompanyViaApi(app, testDb, superAdmin.token);
  const hq = await a.call(a.admin, 'POST', '/api/v1/work-locations', {
    name: 'Kantor Pusat',
    code: 'HQ',
    ...HQ,
    radiusM: 100,
  });
  hqId = hq.json<{ id: string }>().id;
  // Most tests clock in at any time of day: the early limit is tested with a fixed clock below.
  const policy = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
  });
  expect(policy.statusCode, policy.body).toBe(200);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

interface EventBody {
  id: string;
  kind: 'in' | 'out';
  localDate: string;
  location: { latitude: number; longitude: number; accuracyM: number | null } | null;
  nearestLocation: { id: string; code: string } | null;
  distanceM: number | null;
  withinLocation: boolean | null;
  flags: string[];
  note: string | null;
  device: { label: string | null; kind: string } | null;
}

interface TodayBody {
  localDate: string;
  state: string;
  openEvent: EventBody | null;
  events: EventBody[];
  consent: { required: boolean; version: number };
  schedule: { code: string; day: { working: boolean } } | null;
  policy: Record<string, unknown>;
  expectedToWork: boolean;
}

async function employee(payload: Record<string, unknown> = {}, consent = true): Promise<Hired> {
  const hired = await hireEmployee(app, testDb, a, { workLocationId: hqId, ...payload });
  if (consent) {
    const response = await a.call(hired, 'POST', CONSENT, { version: 1 });
    expect(response.statusCode, response.body).toBe(204);
  }
  return hired;
}

function clock(
  who: { token: string },
  kind: 'in' | 'out',
  location: typeof NEAR_HQ | null = NEAR_HQ,
  extra: Record<string, unknown> = {},
  key: string = randomUUID(),
) {
  return a.call(
    who,
    'POST',
    EVENTS,
    { kind, location, deviceTime: new Date().toISOString(), ...extra },
    { 'idempotency-key': key, 'user-agent': ANDROID },
  );
}

const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

async function setPolicy(patch: Record<string, unknown>) {
  const response = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', patch);
  expect(response.statusCode, response.body).toBe(200);
}

describe('the Today card and consent', () => {
  it('shows the schedule, the state and the consent, and records the consent once', async () => {
    const person = await employee({}, false);
    const today = await a.call(person, 'GET', TODAY);
    expect(today.statusCode, today.body).toBe(200);
    const body = today.json<TodayBody>();
    expect(body).toMatchObject({
      localDate: localDateOf('Asia/Jakarta', new Date()),
      state: 'not_clocked_in',
      openEvent: null,
      events: [],
      consent: { required: true, version: 1 },
      schedule: { code: 'REGULER' },
      policy: {
        requireLocation: true,
        accuracyThresholdM: 100,
        noteRequiredWhenFlagged: false,
        locationMode: 'flag',
        locationRetentionDays: 365,
      },
    });

    const refused = await clock(person, 'in');
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'CONSENT_REQUIRED', version: 1 });
    expect(problem(await a.call(person, 'POST', CONSENT, { version: 2 })).code).toBe(
      'CONSENT_VERSION_INVALID',
    );
    expect((await a.call(person, 'POST', CONSENT, { version: 1 })).statusCode).toBe(204);
    expect((await a.call(person, 'POST', CONSENT, { version: 1 })).statusCode).toBe(204);
    expect((await a.call(person, 'GET', TODAY)).json<TodayBody>().consent.required).toBe(false);
    const entries = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.entityType, 'attendance_consent'),
              eq(auditLogs.actorUserId, person.userId),
            ),
          ),
      ),
    );
    expect(entries.map((entry) => entry.action)).toEqual(['accept']);
  });

  it('answers NOT_AN_EMPLOYEE to members without an active employment', async () => {
    expect(problem(await a.call(a.admin, 'GET', TODAY)).code).toBe('NOT_AN_EMPLOYEE');
    // A Company Admin without employment lacks the permission; a super admin has it everywhere.
    expect(problem(await clock(a.admin, 'in')).code).toBe('FORBIDDEN');
    expect(problem(await clock(superAdmin, 'in')).code).toBe('NOT_AN_EMPLOYEE');
    expect(problem(await a.call(superAdmin, 'POST', CONSENT, { version: 1 })).code).toBe(
      'NOT_AN_EMPLOYEE',
    );
    expect(problem(await a.call(a.outsider, 'GET', TODAY)).code).toBe('TENANT_FORBIDDEN');
  });
});

describe('POST /api/v1/attendance/events', () => {
  it('clocks in at a work location and out again, audited without coordinates', async () => {
    const person = await employee();
    const response = await clock(person, 'in');
    expect(response.statusCode, response.body).toBe(201);
    const { event, today } = response.json<{ event: EventBody; today: TodayBody }>();
    expect(event).toMatchObject({
      kind: 'in',
      localDate: localDateOf('Asia/Jakarta', new Date()),
      location: { latitude: -6.20885, longitude: 106.84565, accuracyM: 12 },
      nearestLocation: { id: hqId, code: 'HQ' },
      withinLocation: true,
      flags: [],
      device: { label: 'Chrome · Android', kind: 'mobile' },
    });
    expect(event.distanceM).toBeLessThan(20);
    expect(today).toMatchObject({ state: 'clocked_in', openEvent: { id: event.id } });
    expect(today.events.map((item) => item.id)).toEqual([event.id]);

    expect(problem(await clock(person, 'in')).code).toBe('ALREADY_CLOCKED_IN');
    const out = await clock(person, 'out');
    expect(out.statusCode, out.body).toBe(201);
    expect(out.json<{ today: TodayBody }>().today.state).toBe('clocked_out');
    expect(problem(await clock(person, 'out')).code).toBe('NOT_CLOCKED_IN');

    const audit = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'attendance_event'), eq(auditLogs.entityId, event.id)),
          ),
      ),
    );
    expect(audit).toEqual([
      expect.objectContaining({
        action: 'create',
        changes: null,
        metadata: { kind: 'in', source: 'online', withinLocation: true, flags: [] },
      }),
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/106\.84|latitude|longitude/);
  });

  it('replays the same key and payload, and refuses the key with another payload', async () => {
    const person = await employee();
    const key = randomUUID();
    const deviceTime = new Date().toISOString();
    const first = await clock(person, 'in', NEAR_HQ, { deviceTime }, key);
    expect(first.statusCode).toBe(201);
    const again = await clock(person, 'in', NEAR_HQ, { deviceTime }, key);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<{ event: EventBody }>().event.id).toBe(
      first.json<{ event: EventBody }>().event.id,
    );
    const reused = await clock(person, 'in', FAR, { deviceTime }, key);
    expect(reused.statusCode).toBe(409);
    expect(problem(reused).code).toBe('IDEMPOTENCY_KEY_REUSED');
    const missing = await a.call(person, 'POST', EVENTS, {
      kind: 'out',
      location: NEAR_HQ,
      deviceTime,
    });
    expect(problem(missing).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const count = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx.select().from(attendanceEvents).where(eq(attendanceEvents.createdBy, person.userId)),
      ),
    );
    expect(count).toHaveLength(1);
  });

  it('turns concurrent double taps into one event', async () => {
    const person = await employee();
    const taps = await Promise.all([clock(person, 'in'), clock(person, 'in'), clock(person, 'in')]);
    expect(taps.map((tap) => tap.statusCode).sort()).toEqual([201, 409, 409]);
    const sameKey = await employee();
    const key = randomUUID();
    const deviceTime = new Date().toISOString();
    const replays = await Promise.all([
      clock(sameKey, 'in', NEAR_HQ, { deviceTime }, key),
      clock(sameKey, 'in', NEAR_HQ, { deviceTime }, key),
    ]);
    expect(replays.map((tap) => tap.statusCode).sort()).toEqual([200, 201]);
  });

  it('flags office staff outside every location, and asks for a note when the policy says so', async () => {
    const office = await employee();
    const outside = await clock(office, 'in', FAR);
    expect(outside.json<{ event: EventBody }>().event).toMatchObject({
      withinLocation: false,
      flags: ['outside_location'],
      nearestLocation: { id: hqId },
    });
    expect(outside.json<{ event: EventBody }>().event.distanceM).toBeGreaterThan(3000);

    const field = await employee({ workArrangement: 'field' });
    expect((await clock(field, 'in', FAR)).json<{ event: EventBody }>().event.flags).toEqual([]);

    await setPolicy({ noteRequiredWhenFlagged: true });
    try {
      const withNote = await employee();
      const key = randomUUID();
      const deviceTime = new Date().toISOString();
      const refused = await clock(withNote, 'in', FAR, { deviceTime }, key);
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ code: 'NOTE_REQUIRED', flags: ['outside_location'] });
      const accepted = await clock(
        withNote,
        'in',
        FAR,
        { deviceTime, note: 'Kunjungan klien' },
        key,
      );
      expect(accepted.statusCode, accepted.body).toBe(201);
      expect(accepted.json<{ event: EventBody }>().event.note).toBe('Kunjungan klien');
    } finally {
      await setPolicy({ noteRequiredWhenFlagged: false });
    }
  });

  it('flags low accuracy, and requires a location unless the policy allows none', async () => {
    const person = await employee();
    const blurry = await clock(person, 'in', { ...NEAR_HQ, accuracyM: 250 });
    expect(blurry.json<{ event: EventBody }>().event.flags).toEqual(['low_accuracy']);
    const other = await employee();
    const refused = await clock(other, 'in', null);
    expect(problem(refused)).toMatchObject({
      code: 'LOCATION_REQUIRED',
      errors: [{ path: 'location' }],
    });
    await setPolicy({ requireLocation: false });
    try {
      const noLocation = await clock(other, 'in', null);
      expect(noLocation.statusCode).toBe(201);
      expect(noLocation.json<{ event: EventBody }>().event).toMatchObject({
        location: null,
        nearestLocation: null,
        withinLocation: null,
        flags: ['no_location'],
      });
    } finally {
      await setPolicy({ requireLocation: true });
    }
  });

  it('refuses employees whose employment has not started', async () => {
    const future = await employee({ joinDate: '2030-01-07' });
    const response = await clock(future, 'in');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: 'EMPLOYMENT_NOT_STARTED',
      joinDate: '2030-01-07',
    });
  });

  it('allows at most 20 events per attendance day', async () => {
    const person = await employee();
    for (let index = 0; index < 10; index += 1) {
      expect((await clock(person, 'in')).statusCode).toBe(201);
      expect((await clock(person, 'out')).statusCode).toBe(201);
    }
    const refused = await clock(person, 'in');
    expect(refused.statusCode).toBe(409);
    expect(problem(refused).code).toBe('DAILY_EVENT_LIMIT');
  });
});

describe('GET /api/v1/me/attendance/events', () => {
  it('lists own events of a range of at most 31 days', async () => {
    const person = await employee();
    await clock(person, 'in');
    const today = localDateOf('Asia/Jakarta', new Date());
    const list = await a.call(person, 'GET', '/api/v1/me/attendance/events');
    expect(list.json<{ data: EventBody[] }>().data).toHaveLength(1);
    const explicit = await a.call(
      person,
      'GET',
      `/api/v1/me/attendance/events?from=${today}&to=${today}`,
    );
    expect(explicit.json<{ data: EventBody[] }>().data[0]?.location).not.toBeNull();
    expect(
      problem(
        await a.call(person, 'GET', '/api/v1/me/attendance/events?from=2026-12-02&to=2026-12-01'),
      ).code,
    ).toBe('DATE_RANGE_INVALID');
    expect(
      problem(
        await a.call(person, 'GET', '/api/v1/me/attendance/events?from=2026-01-01&to=2026-02-01'),
      ).code,
    ).toBe('DATE_RANGE_TOO_LONG');
    expect(problem(await a.call(a.hr, 'GET', '/api/v1/me/attendance/events')).code).toBe(
      'NOT_AN_EMPLOYEE',
    );
  });
});

describe('time rules (fixed clock)', () => {
  /** Calls the service as the employee at a chosen instant. */
  function at(person: Hired) {
    const service = app.get(ClockService);
    const context = () => userContext(person.userId);
    return {
      clock: (kind: 'in' | 'out', iso: string, location: typeof NEAR_HQ | null = NEAR_HQ) =>
        runWithContext(context(), () =>
          service.record(
            a.companyId,
            randomUUID(),
            { kind, location, deviceTime: iso },
            new Date(iso),
          ),
        ),
      today: (iso: string) =>
        runWithContext(context(), () => service.today(a.companyId, new Date(iso))),
    };
  }

  async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
    try {
      await promise;
    } catch (error) {
      return (error as { problem?: { code?: string; extensions?: Record<string, unknown> } })
        .problem?.code;
    }
    return undefined;
  }

  it('refuses a clock-in earlier than the policy allows on a working day only', async () => {
    await setPolicy({ clockInEarlyMinutes: 120 });
    try {
      const person = at(await employee());
      // Monday 2027-03-01, 05:59 in Jakarta: the Reguler day opens at 06:00.
      let error: unknown;
      try {
        await person.clock('in', '2027-02-28T22:59:00Z');
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({
        problem: {
          code: 'CLOCK_IN_TOO_EARLY',
          extensions: { opensAt: '2027-02-28T23:00:00.000Z' },
        },
      });
      expect((await person.clock('in', '2027-02-28T23:00:00Z')).created).toBe(true);

      // Saturday 2027-03-06 is a day off: no limit.
      const weekend = at(await employee());
      expect(await codeOf(weekend.clock('in', '2027-03-05T20:00:00Z'))).toBeUndefined();

      // A company holiday on Tuesday 2027-03-02: no limit either.
      await a.call(a.admin, 'POST', '/api/v1/holidays', {
        name: 'Hari jadi',
        startDate: '2027-03-02',
      });
      const holiday = at(await employee());
      expect(await codeOf(holiday.clock('in', '2027-03-01T20:00:00Z'))).toBeUndefined();
      expect(await holiday.today('2027-03-01T21:00:00Z')).toMatchObject({
        localDate: '2027-03-02',
        expectedToWork: false,
        holiday: { name: 'Hari jadi', scope: 'company' },
      });
    } finally {
      await setPolicy({ clockInEarlyMinutes: null });
    }
  });

  it('keeps a clock-out after midnight on the clock-in day, and expires old clock-ins', async () => {
    const person = at(await employee());
    // In at 21:00 Jakarta on Monday 2027-03-08, out at 01:30 on Tuesday.
    const lateIn = await person.clock('in', '2027-03-08T14:00:00Z');
    expect(lateIn.event.row.localDate).toBe('2027-03-08');
    const today = await person.today('2027-03-08T18:30:00Z');
    expect(today).toMatchObject({ localDate: '2027-03-08', state: 'clocked_in' });
    const out = await person.clock('out', '2027-03-08T18:30:00Z');
    expect(out.event.row.localDate).toBe('2027-03-08');

    // An open clock-in older than maxShiftHours (16) no longer blocks a new one.
    await person.clock('in', '2027-03-10T01:00:00Z');
    expect(await codeOf(person.clock('in', '2027-03-10T16:59:00Z'))).toBe('ALREADY_CLOCKED_IN');
    const next = await person.clock('in', '2027-03-10T17:00:00Z');
    expect(next.created).toBe(true);
    expect(await codeOf(person.clock('out', '2027-03-11T09:01:00Z'))).toBe('NOT_CLOCKED_IN');
  });
});

describe('attendance.location.anonymize', () => {
  it('removes location data after the retention period, once, with one audit entry', async () => {
    const company = await setUpCompanyViaApi(app, testDb, superAdmin.token, {
      defaultTimezone: 'Asia/Jayapura',
    });
    await company.call(company.admin, 'PATCH', '/api/v1/attendance-policy', {
      clockInEarlyMinutes: null,
      locationRetentionDays: 90,
    });
    const hired = await hireEmployee(app, testDb, company, { joinDate: '2026-01-05' });
    await company.call(hired, 'POST', CONSENT, { version: 1 });
    const service = app.get(ClockService);
    const record = (kind: 'in' | 'out', iso: string) =>
      runWithContext(userContext(hired.userId), () =>
        service.record(
          company.companyId,
          randomUUID(),
          { kind, location: NEAR_HQ, deviceTime: iso },
          new Date(iso),
        ),
      );
    const old = await record('in', '2026-03-02T00:00:00Z');
    await record('out', '2026-03-02T09:00:00Z');
    const recent = await record('in', '2026-11-30T00:00:00Z');

    // 02:00 in Jayapura on 2026-12-04 is 17:00 UTC the day before; Jakarta's companies are at 00:00.
    const processor = new AttendanceProcessor(
      app.get(LocationAnonymizer),
      app.get(GeocodingService),
      new ClockOutReminders(
        app.get(DbContext),
        app.get(CompaniesService),
        app.get(AttendancePolicyService),
        app.get(EmployeeReader),
        app.get(UsersService),
        app.get(WorkLocationsService),
        app.get(EmailService),
      ),
    );
    const now = new Date('2026-12-03T17:00:00Z');
    const run = () => runWithContext(systemContext('test'), () => processor.anonymize({}, now));
    expect(await app.get(LocationAnonymizer).dueCompanies(now)).toEqual([company.companyId]);
    expect(await run()).toEqual({ companies: 1, anonymized: 2 });
    expect(await run()).toEqual({ companies: 1, anonymized: 0 });

    const rows = await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx.select().from(attendanceEvents).where(eq(attendanceEvents.companyId, company.companyId)),
      ),
    );
    const oldRow = rows.find((row) => row.id === old.event.row.id);
    expect(oldRow).toMatchObject({
      latitude: null,
      longitude: null,
      accuracyM: null,
      distanceM: null,
      device: null,
      withinLocation: old.event.row.withinLocation,
      localDate: '2026-03-02',
      anonymizedAt: now,
    });
    expect(rows.find((row) => row.id === recent.event.row.id)).toMatchObject({
      latitude: NEAR_HQ.latitude,
      anonymizedAt: null,
    });
    const audit = await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'attendance_policy'), eq(auditLogs.action, 'anonymize')),
          ),
      ),
    );
    expect(audit).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ count: 2, locationRetentionDays: 90 }),
      }),
    ]);
  });
});

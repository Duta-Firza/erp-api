import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { localDateOf, zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { attendanceEvents, auditLogs } from '../../../src/db/schema';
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
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 12 };
const FAR = { latitude: -6.175392, longitude: 106.827153, accuracyM: 15 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let hqId: string;

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  a = await setUpCompanyViaApi(app, testDb, await signIn(app, admin.email));
  hqId = (
    await a.call(a.admin, 'POST', '/api/v1/work-locations', { name: 'HQ', code: 'HQ', ...HQ })
  ).json<{ id: string }>().id;
  await setPolicy({ clockInEarlyMinutes: null });
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

async function setPolicy(patch: Record<string, unknown>) {
  const response = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', patch);
  expect(response.statusCode, response.body).toBe(200);
}

async function employee(payload: Record<string, unknown> = {}): Promise<Hired> {
  const hired = await hireEmployee(app, testDb, a, {
    workLocationId: hqId,
    joinDate: '2026-01-05',
    ...payload,
  });
  await a.call(hired, 'POST', '/api/v1/attendance/consent', { version: 1 });
  return hired;
}

interface EventBody {
  id: string;
  kind: string;
  occurredAt: string;
  deviceTime: string;
  localDate: string;
  source: string;
  flags: string[];
  note: string | null;
}

function send(
  who: Hired,
  body: Record<string, unknown>,
  key: string = randomUUID(),
): Promise<InjectResponse> {
  return a.call(who, 'POST', EVENTS, { location: NEAR_HQ, ...body }, { 'idempotency-key': key });
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('offline clock events', () => {
  it('stores the corrected device time with the offline flag, and replays the same key', async () => {
    const person = await employee();
    const deviceTime = ago(2 * HOUR);
    const key = randomUUID();
    const response = await send(
      person,
      { kind: 'in', source: 'offline', deviceTime, clockOffsetMs: 90_000 },
      key,
    );
    expect(response.statusCode, response.body).toBe(201);
    const { event, today } = response.json<{
      event: EventBody;
      today: { state: string; policy: Record<string, unknown> };
    }>();
    expect(event).toMatchObject({ kind: 'in', source: 'offline', flags: ['offline'] });
    expect(Date.parse(event.occurredAt)).toBe(Date.parse(deviceTime) + 90_000);
    expect(event.localDate).toBe(localDateOf('Asia/Jakarta', new Date(event.occurredAt)));
    expect(today).toMatchObject({
      state: 'clocked_in',
      policy: { allowOffline: true, offlineMaxAgeHours: 72 },
    });
    const replay = await send(
      person,
      { kind: 'in', source: 'offline', deviceTime, clockOffsetMs: 90_000 },
      key,
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json<{ event: EventBody }>().event.id).toBe(event.id);
    const changed = await send(
      person,
      { kind: 'in', source: 'offline', deviceTime, clockOffsetMs: 0 },
      key,
    );
    expect(problem(changed).code).toBe('IDEMPOTENCY_KEY_REUSED');

    // The next online tap closes the offline clock-in.
    const out = await send(person, { kind: 'out', deviceTime: new Date().toISOString() });
    expect(out.statusCode, out.body).toBe(201);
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
    expect(audit[0]?.metadata).toMatchObject({ kind: 'in', source: 'offline', flags: ['offline'] });
    expect(
      (audit[0]?.metadata as { delayMinutes?: number } | undefined)?.delayMinutes ?? 0,
    ).toBeGreaterThanOrEqual(118);
  });

  it('ignores the clock offset of online events', async () => {
    const person = await employee();
    const before = Date.now();
    const response = await send(person, {
      kind: 'in',
      deviceTime: ago(HOUR),
      clockOffsetMs: -HOUR,
    });
    const event = response.json<{ event: EventBody }>().event;
    expect(event.source).toBe('online');
    expect(Date.parse(event.occurredAt)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('refuses times too far ahead or too old, and offline events the policy forbids', async () => {
    const person = await employee();
    const future = await send(person, {
      kind: 'in',
      source: 'offline',
      deviceTime: new Date(Date.now() + 10 * MINUTE).toISOString(),
    });
    expect(problem(future).code).toBe('DEVICE_TIME_INVALID');
    const corrected = await send(person, {
      kind: 'in',
      source: 'offline',
      deviceTime: new Date(Date.now() + 10 * MINUTE).toISOString(),
      clockOffsetMs: -10 * MINUTE,
    });
    expect(corrected.statusCode, corrected.body).toBe(201);

    const other = await employee();
    const old = await send(other, { kind: 'in', source: 'offline', deviceTime: ago(73 * HOUR) });
    expect(old.statusCode).toBe(422);
    expect(old.json()).toMatchObject({ code: 'OFFLINE_EVENT_TOO_OLD', offlineMaxAgeHours: 72 });
    const tooBig = await send(other, {
      kind: 'in',
      source: 'offline',
      deviceTime: ago(HOUR),
      clockOffsetMs: 25 * HOUR,
    });
    expect(problem(tooBig).code).toBe('VALIDATION_FAILED');

    await setPolicy({ allowOffline: false });
    try {
      const refused = await send(other, { kind: 'in', source: 'offline', deviceTime: ago(HOUR) });
      expect(problem(refused).code).toBe('OFFLINE_NOT_ALLOWED');
    } finally {
      await setPolicy({ allowOffline: true });
    }
  });

  it('needs no note for a flagged offline event', async () => {
    await setPolicy({ noteRequiredWhenFlagged: true });
    try {
      const person = await employee();
      const online = await send(person, { kind: 'in', location: FAR, deviceTime: ago(0) });
      expect(problem(online).code).toBe('NOTE_REQUIRED');
      const offline = await send(person, {
        kind: 'in',
        source: 'offline',
        location: FAR,
        deviceTime: ago(30 * MINUTE),
      });
      expect(offline.statusCode, offline.body).toBe(201);
      expect(offline.json<{ event: EventBody }>().event.flags).toEqual([
        'outside_location',
        'offline',
      ]);
    } finally {
      await setPolicy({ noteRequiredWhenFlagged: false });
    }
  });
});

describe('offline events between existing events', () => {
  /** Records an event through the service at a chosen server time. */
  function record(person: Hired, body: Record<string, unknown>, now: Date) {
    return runWithContext(userContext(person.userId), () =>
      app.get(ClockService).record(
        a.companyId,
        randomUUID(),
        {
          kind: 'in',
          location: NEAR_HQ,
          deviceTime: now.toISOString(),
          ...body,
        } as Parameters<ClockService['record']>[2],
        now,
      ),
    );
  }

  async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
    try {
      await promise;
    } catch (error) {
      return (error as { problem?: { code?: string } }).problem?.code;
    }
    return undefined;
  }

  const at = (time: string) => {
    const [hours, minutes] = time.split(':').map(Number);
    return zonedInstant('2026-12-07', (hours ?? 0) * 60 + (minutes ?? 0), 'Asia/Jakarta');
  };

  it('joins the clock-in open at its time, keeps the alternation, and lands on its day', async () => {
    const person = await employee();
    await record(person, { kind: 'in' }, at('08:00'));
    await record(person, { kind: 'out' }, at('17:00'));

    // A clock-out at 12:00 would come before the 17:00 clock-out of the same clock-in.
    const offlineOut = (time: string, now: string) =>
      record(
        person,
        { kind: 'out', source: 'offline', deviceTime: at(time).toISOString() },
        at(now),
      );
    expect(await codeOf(offlineOut('12:00', '18:00'))).toBe('OFFLINE_EVENT_CONFLICT');
    // A clock-in at 12:00 would open a second shift inside the first one.
    expect(
      await codeOf(
        record(
          person,
          { kind: 'in', source: 'offline', deviceTime: at('12:00').toISOString() },
          at('18:00'),
        ),
      ),
    ).toBe('OFFLINE_EVENT_CONFLICT');
    // Nothing open at 17:30: a clock-out there is NOT_CLOCKED_IN.
    expect(await codeOf(offlineOut('17:30', '18:00'))).toBe('NOT_CLOCKED_IN');

    // A field visit captured offline after the shift: in at 18:30, then out at 19:00, sent in order.
    const visitIn = await record(
      person,
      { kind: 'in', source: 'offline', deviceTime: at('18:30').toISOString() },
      at('20:00'),
    );
    const visitOut = await offlineOut('19:00', '20:01');
    expect(visitIn.event.row).toMatchObject({ localDate: '2026-12-07', source: 'offline' });
    expect(visitOut.event.row.localDate).toBe('2026-12-07');
    expect(visitOut.event.row.occurredAt).toEqual(at('19:00'));

    const stored = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select({ kind: attendanceEvents.kind, source: attendanceEvents.source })
          .from(attendanceEvents)
          .where(eq(attendanceEvents.employeeId, person.employeeId))
          .orderBy(attendanceEvents.occurredAt),
      ),
    );
    expect(stored).toEqual([
      { kind: 'in', source: 'online' },
      { kind: 'out', source: 'online' },
      { kind: 'in', source: 'offline' },
      { kind: 'out', source: 'offline' },
    ]);
  });

  it('applies the early clock-in limit at the event time', async () => {
    await setPolicy({ clockInEarlyMinutes: 60 });
    try {
      const person = await employee();
      // Monday 2026-12-07: Reguler opens at 07:00 with a 60-minute allowance.
      const early = record(
        person,
        { kind: 'in', source: 'offline', deviceTime: at('06:30').toISOString() },
        at('09:00'),
      );
      expect(await codeOf(early)).toBe('CLOCK_IN_TOO_EARLY');
      const onTime = await record(
        person,
        { kind: 'in', source: 'offline', deviceTime: at('07:05').toISOString() },
        at('09:00'),
      );
      expect(onTime.created).toBe(true);
    } finally {
      await setPolicy({ clockInEarlyMinutes: null });
    }
  });
});

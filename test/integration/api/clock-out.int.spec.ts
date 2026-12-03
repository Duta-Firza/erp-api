import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import { ClockOutReminders } from '../../../src/attendance/reminders/clock-out-reminders';
import { addDays, localDateOf, zonedInstant } from '../../../src/attendance/time/local-time';
import { runWithContext, systemContext } from '../../../src/common/context/request-context';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { attendanceDays, auditLogs, users } from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb, userContext } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Mailpit, startMailpit } from '../../support/mailpit';
import { type Hired, hireEmployee } from '../../support/people';
import { startTestWorker } from '../../support/worker';

/** Own Redis database: the worker sends the reminder emails to Mailpit. */
const REDIS_DB = 13;
const DATE = '2026-11-16';
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };
const REASON = 'Lupa absen pulang, dikonfirmasi atasan';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let worker: INestApplicationContext;
let mailpit: Mailpit;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
const people = {} as Record<'budi' | 'siti' | 'dewi' | 'eko', Hired>;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

async function clock(person: Hired, kind: 'in' | 'out', date: string, time: string) {
  const [hours = 0, minutes = 0] = time.split(':').map(Number);
  const instant = zonedInstant(date, hours * 60 + minutes, 'Asia/Jakarta');
  await runWithContext(userContext(person.userId), () =>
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

function compute(person: Hired, date: string, now?: Date) {
  return asSystem(() =>
    app
      .get(AttendanceDaysService)
      .compute(a.companyId, person.employeeId, date, now === undefined ? {} : { now }),
  );
}

function remind(iso: string) {
  return runWithContext(systemContext('test'), () =>
    worker.get(ClockOutReminders).run(new Date(iso), a.companyId),
  );
}

function dayOf(person: Hired, date: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(attendanceDays)
        .where(
          and(eq(attendanceDays.employeeId, person.employeeId), eq(attendanceDays.localDate, date)),
        );
      return row;
    }),
  );
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  mailpit = await startMailpit();
  // The API queues on the default Redis database, where no worker computes days: the tests
  // compute them with a chosen "now".
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  worker = await startTestWorker(REDIS_DB, {
    DATABASE_URL: database.appUrl,
    SMTP_HOST: mailpit.host,
    SMTP_PORT: mailpit.smtpPort,
  });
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
  const hire = (fullName: string) =>
    hireEmployee(app, testDb, a, { fullName, joinDate: '2026-01-05' });
  people.budi = await hire('Budi Lupa');
  people.siti = await hire('Siti Pulang');
  people.dewi = await hire('Dewi Nonaktif');
  people.eko = await hire('Eko Malam');
  for (const person of Object.values(people)) {
    await a.call(person, 'POST', '/api/v1/attendance/consent', { version: 1 });
  }
}, 120_000);

afterAll(async () => {
  await app?.close();
  await worker?.close();
  await mailpit?.stop();
  await testDb?.close();
  await database?.drop();
});

describe('the clock-out reminder (ATT-11)', () => {
  it('emails one reminder a day after the expected end, never after a clock-out', async () => {
    await clock(people.budi, 'in', DATE, '08:05');
    await clock(people.siti, 'in', DATE, '08:00');
    await clock(people.siti, 'out', DATE, '16:00');
    await clock(people.dewi, 'in', DATE, '08:00');
    await testDb.db
      .update(users)
      .set({ status: 'disabled' })
      .where(eq(users.id, people.dewi.userId));
    const evening = new Date('2026-11-16T10:30:00Z');
    for (const person of [people.budi, people.siti, people.dewi]) {
      await compute(person, DATE, evening);
    }
    expect((await dayOf(people.budi, DATE))?.status).toBe('open');

    // 17:00 WIB plus 60 minutes is 11:00 UTC.
    expect(await remind('2026-11-16T10:59:00Z')).toEqual({ companies: 1, sent: 0, skipped: 0 });
    expect(await remind('2026-11-16T11:00:00Z')).toEqual({ companies: 1, sent: 1, skipped: 1 });
    expect(await remind('2026-11-16T11:15:00Z')).toEqual({ companies: 1, sent: 0, skipped: 1 });
    expect((await dayOf(people.budi, DATE))?.clockOutRemindedAt?.toISOString()).toBe(
      '2026-11-16T11:00:00.000Z',
    );

    const message = await mailpit.waitForMessage(people.budi.email);
    expect(message.Subject).toBe('Anda belum absen pulang');
    expect(message.Text).toContain('Halo Budi Lupa,');
    expect(message.Text).toContain(
      'Anda absen masuk pada Senin, 16 November 2026 pukul 08:05 WIB di Kantor Pusat',
    );
    expect(await mailpit.messagesTo(people.siti.email)).toEqual([]);
    expect(await mailpit.messagesTo(people.dewi.email)).toEqual([]);
  });

  it('sends nothing when the company turns reminders off', async () => {
    const off = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
      clockOutReminderMinutes: null,
    });
    expect(off.json()).toMatchObject({ clockOutReminderMinutes: null });
    await clock(people.eko, 'in', '2026-11-17', '08:00');
    await compute(people.eko, '2026-11-17', new Date('2026-11-17T10:30:00Z'));
    expect(await remind('2026-11-17T12:00:00Z')).toEqual({ companies: 0, sent: 0, skipped: 0 });
    const on = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
      clockOutReminderMinutes: 15,
    });
    expect(on.json()).toMatchObject({ clockOutReminderMinutes: 15 });
    const tooShort = await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
      clockOutReminderMinutes: 10,
    });
    expect(problem(tooShort).code).toBe('VALIDATION_FAILED');
  });
});

describe('POST /api/v1/attendance/employees/{id}/days/{date}/clock-out', () => {
  const url = (person: Hired, date: string) =>
    `/api/v1/attendance/employees/${person.employeeId}/days/${date}/clock-out`;

  it('records the clock-out as HR and recomputes the day to present', async () => {
    await compute(people.budi, DATE);
    expect((await dayOf(people.budi, DATE))?.status).toBe('incomplete');
    const response = await a.call(a.hr, 'POST', url(people.budi, DATE), {
      time: '17:30',
      reason: `  ${REASON}  `,
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({
      event: {
        kind: 'out',
        source: 'hr',
        flags: ['manual'],
        note: REASON,
        location: null,
        localDate: DATE,
        occurredAt: '2026-11-16T10:30:00.000Z',
      },
      day: { date: DATE, status: 'present', lastOutAt: '2026-11-16T10:30:00.000Z' },
    });
    // The reminder mark survives the recomputation.
    expect((await dayOf(people.budi, DATE))?.clockOutRemindedAt).not.toBeNull();

    const audits = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'attendance_event'), eq(auditLogs.actorUserId, a.hr.id)),
          ),
      ),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({
      kind: 'out',
      source: 'hr',
      reason: REASON,
      time: '17:30',
    });

    const own = await a.call(people.budi, 'GET', `/api/v1/me/attendance/days/${DATE}`);
    expect(own.json<{ events: { source: string; note: string | null }[] }>().events.at(-1)).toEqual(
      expect.objectContaining({ source: 'hr', note: REASON }),
    );
    const again = await a.call(a.hr, 'POST', url(people.budi, DATE), {
      time: '17:30',
      reason: REASON,
    });
    expect(problem(again).code).toBe('DAY_NOT_INCOMPLETE');
  });

  it('refuses times outside the shift, short reasons, other roles and other companies', async () => {
    await compute(people.eko, '2026-11-17');
    const at = (time: string) =>
      a.call(a.hr, 'POST', url(people.eko, '2026-11-17'), { time, reason: REASON });
    // 07:00 is before the 08:00 clock-in, so the next morning: 23 hours, over the 16-hour limit.
    expect(problem(await at('07:00')).code).toBe('CLOCK_OUT_TIME_INVALID');
    expect(problem(await at('08:00')).code).toBe('CLOCK_OUT_TIME_INVALID');
    const short = await a.call(a.hr, 'POST', url(people.eko, '2026-11-17'), {
      time: '17:00',
      reason: 'lupa',
    });
    expect(problem(short).code).toBe('VALIDATION_FAILED');
    const employee = await a.call(people.siti, 'POST', url(people.eko, '2026-11-17'), {
      time: '17:00',
      reason: REASON,
    });
    expect(problem(employee).code).toBe('FORBIDDEN');
    const other = await b.call(b.hr, 'POST', url(people.eko, '2026-11-17'), {
      time: '17:00',
      reason: REASON,
    });
    expect(other.statusCode).toBe(404);
    const present = await a.call(a.hr, 'POST', url(people.siti, DATE), {
      time: '17:00',
      reason: REASON,
    });
    expect(problem(present).code).toBe('DAY_NOT_INCOMPLETE');
    expect((await at('00:00')).statusCode).toBe(201);
  });
});

describe('the incomplete notice on the Today card', () => {
  it('lists the incomplete days of the last week', async () => {
    const today = localDateOf('Asia/Jakarta', new Date());
    const recent = addDays(today, -2);
    await clock(people.dewi, 'in', recent, '08:00');
    await testDb.db.update(users).set({ status: 'active' }).where(eq(users.id, people.dewi.userId));
    await compute(people.dewi, recent);
    const response = await a.call(people.dewi, 'GET', '/api/v1/me/attendance/today');
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<{ incompleteDays: { date: string }[] }>().incompleteDays).toEqual([
      { date: recent },
    ]);
    const budi = await a.call(people.budi, 'GET', '/api/v1/me/attendance/today');
    expect(budi.json<{ incompleteDays: unknown[] }>().incompleteDays).toEqual([]);
  });
});

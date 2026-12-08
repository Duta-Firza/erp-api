import { randomBytes, randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApprovalCallbackContext } from '../../../src/approvals/engine/contract';
import { ClockService } from '../../../src/attendance/clock/clock.service';
import { AttendanceCorrectionApprovals } from '../../../src/attendance/corrections/correction-approval-handler';
import { AttendanceDaysService } from '../../../src/attendance/days/attendance-days.service';
import {
  addDays,
  isoWeekdayOf,
  localDateOf,
  localMinutesOf,
  zonedInstant,
} from '../../../src/attendance/time/local-time';
import { runWithContext } from '../../../src/common/context/request-context';
import { ProblemException } from '../../../src/common/problem/problem.exception';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import type { Transaction } from '../../../src/db/db-context';
import {
  approvalInstances,
  attendanceCorrections,
  attendanceDays,
  attendanceEvents,
  attendanceEventVoids,
  auditLogs,
  employees,
  files,
} from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { notificationsOf } from '../../support/approvals';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantGroupRole,
  insertUser,
  type TestDb,
  uniqueSuffix,
  userContext,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { sqlStateOf } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

/**
 * Attendance corrections (ATT-12). The API queues day jobs on a Redis database without a day
 * worker, so the tests compute days directly.
 */
const ZONE = 'Asia/Jakarta';
const NEAR = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };
const URL = '/api/v1/attendance/corrections';
const REASON = 'Lupa absen pulang karena rapat di luar kantor';
const INSUFFICIENT_PRIVILEGE = '42501';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;
let a: CompanyFixture;
let andi: Hired;
const people = {} as Record<'rina' | 'budi' | 'siti' | 'eko' | 'dewi' | 'fajar' | 'gita', Hired>;
const today = localDateOf(ZONE, new Date());

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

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

function instant(date: string, time: string): Date {
  const [hours = 0, minutes = 0] = time.split(':').map(Number);
  return zonedInstant(date, hours * 60 + minutes, ZONE);
}

async function clock(person: Hired, kind: 'in' | 'out', at: Date) {
  return runWithContext(userContext(person.userId), () =>
    app
      .get(ClockService)
      .record(
        a.companyId,
        randomUUID(),
        { kind, location: NEAR, deviceTime: at.toISOString() },
        at,
      ),
  );
}

function compute(person: Hired, date: string) {
  return asSystem(() =>
    app.get(AttendanceDaysService).compute(a.companyId, person.employeeId, date),
  );
}

function rows<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return asSystem(() => testDb.dbContext.withTenant(a.companyId, fn));
}

const eventsOf = (person: Hired, date: string) =>
  rows((tx) =>
    tx
      .select()
      .from(attendanceEvents)
      .where(
        and(
          eq(attendanceEvents.employeeId, person.employeeId),
          eq(attendanceEvents.localDate, date),
        ),
      )
      .orderBy(attendanceEvents.occurredAt),
  );

const submit = (person: Hired, body: Record<string, unknown>, key: string = randomUUID()) =>
  a.call(person, 'POST', URL, { reason: REASON, ...body }, { 'idempotency-key': key });

async function instanceOf(correctionId: string): Promise<string> {
  const [row] = await rows((tx) =>
    tx
      .select({ id: approvalInstances.id })
      .from(approvalInstances)
      .where(eq(approvalInstances.requestId, correctionId)),
  );
  return row?.id ?? '';
}

async function correctionRow(id: string) {
  const [row] = await rows((tx) =>
    tx.select().from(attendanceCorrections).where(eq(attendanceCorrections.id, id)),
  );
  return row;
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superToken = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, superToken);
  await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', {
    clockInEarlyMinutes: null,
    attendanceStartDate: addDays(today, -30),
  });
  andi = await hireEmployee(app, testDb, a, { fullName: 'Andi Pratama' });
  for (const [key, fullName] of [
    ['rina', 'Rina Wijaya'],
    ['budi', 'Budi Santoso'],
    ['siti', 'Siti Rahayu'],
    ['eko', 'Eko Malam'],
    ['dewi', 'Dewi Lestari'],
    ['fajar', 'Fajar Nugroho'],
    ['gita', 'Gita Purnama'],
  ] as const) {
    people[key] = await hireEmployee(app, testDb, a, {
      fullName,
      managerEmployeeId: andi.employeeId,
    });
    await a.call(people[key], 'POST', '/api/v1/attendance/consent', { version: 1 });
  }
}, 120_000);

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

describe('asking for a correction (ATT-12)', () => {
  it('previews, submits and applies the approval: the day goes from incomplete to present', async () => {
    const { rina } = people;
    const date = pastWeekday(1);
    await clock(rina, 'in', instant(date, '07:30'));
    expect((await compute(rina, date))?.status).toBe('incomplete');
    const changes = [{ action: 'add', kind: 'out', time: '16:30' }];

    const preview = await a.call(rina, 'POST', `${URL}/preview`, { date, changes });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      date,
      timezone: ZONE,
      before: { status: 'incomplete', workedMinutes: 0, events: [{ kind: 'in', change: 'none' }] },
      after: {
        status: 'present',
        workedMinutes: 480,
        events: [
          { kind: 'in', change: 'none' },
          { kind: 'out', change: 'add', id: null, source: 'correction' },
        ],
      },
      errors: [],
    });

    const created = await submit(rina, { date, changes });
    expect(created.statusCode, created.body).toBe(201);
    const correction = created.json<{ id: string }>();
    expect(created.json()).toMatchObject({
      status: 'pending',
      origin: 'self',
      changeSummary: '+ Pulang 16:30',
      approval: { pendingApprovers: [{ fullName: 'Andi Pratama' }] },
      can: { withdraw: true },
    });
    const day = await a.call(rina, 'GET', `/api/v1/me/attendance/days/${date}`);
    expect(day.json()).toMatchObject({
      correction: { id: correction.id, status: 'pending' },
      canRequestCorrection: false,
    });

    const instanceId = await instanceOf(correction.id);
    const inbox = await a.call(andi, 'GET', `/api/v1/approvals/${instanceId}`);
    expect(inbox.json()).toMatchObject({
      card: {
        title: 'Koreksi absensi',
        subtitle: '+ Pulang 16:30',
        period: { from: date, to: date },
        link: `attendance/corrections/${correction.id}`,
      },
    });
    const approved = await a.call(andi, 'POST', `/api/v1/approvals/${instanceId}/approve`, {
      step: 1,
    });
    expect(approved.statusCode, approved.body).toBe(200);

    const detail = await a.call(rina, 'GET', `${URL}/${correction.id}`);
    expect(detail.json()).toMatchObject({
      status: 'approved',
      decidedBy: { fullName: 'Andi Pratama' },
      after: { status: 'present', events: [{ kind: 'in' }, { kind: 'out', change: 'add' }] },
      can: { withdraw: false },
    });
    expect(detail.json<{ appliedAt: string | null }>().appliedAt).not.toBeNull();
    const events = await eventsOf(rina, date);
    const added = events.find((event) => event.source === 'correction');
    expect(added).toMatchObject({
      kind: 'out',
      flags: ['correction'],
      correctionId: correction.id,
      createdBy: rina.userId,
      idempotencyKey: `correction:${correction.id}:1`,
      latitude: null,
      nearestLocationId: null,
    });
    expect(added?.occurredAt).toEqual(instant(date, '16:30'));
    expect(detail.json<{ after: { events: { id: string | null }[] } }>().after.events[1]?.id).toBe(
      added?.id,
    );

    const computed = await compute(rina, date);
    expect(computed).toMatchObject({ status: 'present', workedMinutes: 480 });
    expect(computed?.flags).toContain('correction');
    const view = await a.call(rina, 'GET', `/api/v1/me/attendance/days/${date}`);
    expect(view.json()).toMatchObject({
      day: { status: 'present' },
      correction: { id: correction.id, status: 'approved' },
      events: [
        { kind: 'in', voided: false, correctionId: null },
        {
          kind: 'out',
          source: 'correction',
          correctionId: correction.id,
          correctionApprovedBy: { userId: andi.userId, fullName: 'Andi Pratama' },
          location: null,
        },
      ],
    });

    const audit = await rows((tx) =>
      tx
        .select({ entityType: auditLogs.entityType, action: auditLogs.action })
        .from(auditLogs)
        .where(and(eq(auditLogs.companyId, a.companyId), eq(auditLogs.entityId, correction.id))),
    );
    expect(audit.map((entry) => entry.action).sort()).toEqual(['approve', 'create']);
    const eventAudit = await rows((tx) =>
      tx
        .select({ metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, 'attendance_event'),
            eq(auditLogs.entityId, added?.id ?? ''),
          ),
        ),
    );
    expect(eventAudit[0]?.metadata).toMatchObject({
      source: 'correction',
      correctionId: correction.id,
    });
  });

  it('strikes a changed clock-in through, and the computation ignores it', async () => {
    const { budi } = people;
    const date = pastWeekday(2);
    await clock(budi, 'in', instant(date, '08:47'));
    await clock(budi, 'out', instant(date, '17:00'));
    expect((await compute(budi, date))?.lateMinutes).toBeGreaterThan(0);
    const [lateIn] = await eventsOf(budi, date);
    const created = await submit(budi, {
      date,
      changes: [
        { action: 'void', eventId: lateIn?.id },
        { action: 'add', kind: 'in', time: '08:00' },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect(created.json()).toMatchObject({
      changeSummary: 'Masuk 08:47 → 08:00',
      changes: [{ action: 'void', eventId: lateIn?.id, event: { kind: 'in' } }, { action: 'add' }],
    });
    await a.call(andi, 'POST', `/api/v1/approvals/${await instanceOf(id)}/approve`, { step: 1 });
    expect(await compute(budi, date)).toMatchObject({ status: 'present', lateMinutes: 0 });

    const view = await a.call(budi, 'GET', `/api/v1/me/attendance/days/${date}`);
    const listed = view.json<{ events: { id: string; voided: boolean; source: string }[] }>()
      .events;
    expect(listed.map((event) => [event.source, event.voided])).toEqual([
      ['correction', false],
      ['online', true],
      ['online', false],
    ]);
    expect(view.json()).toMatchObject({
      events: [{}, { id: lateIn?.id, voidedByCorrectionId: id }, {}],
    });

    const report = (extra: string) =>
      a.call(
        a.hr,
        'GET',
        `/api/v1/attendance/reports/events?from=${date}&to=${date}&q=Budi${extra}`,
      );
    const active = (await report('')).json<{ data: { voided: boolean }[] }>().data;
    expect(active).toHaveLength(2);
    const all = (await report('&includeVoided=true')).json<{
      data: { id: string; voided: boolean; correctionId: string | null }[];
    }>().data;
    expect(all).toHaveLength(3);
    expect(all.find((row) => row.id === lateIn?.id)?.voided).toBe(true);
    expect(all.filter((row) => row.correctionId === id)).toHaveLength(1);
    const recap = await a.call(
      a.hr,
      'GET',
      `/api/v1/attendance/reports/recap?from=${date}&to=${date}&q=Budi`,
    );
    expect(recap.json()).toMatchObject({ data: [{ correctedDays: 1 }] });
  });

  it('refuses an approval once the day changed (CORRECTION_CONFLICT) and rolls it back', async () => {
    const { siti } = people;
    const date = pastWeekday(1);
    await clock(siti, 'in', instant(date, '08:00'));
    await compute(siti, date);
    const created = await submit(siti, {
      date,
      changes: [{ action: 'add', kind: 'out', time: '17:00' }],
    });
    const id = created.json<{ id: string }>().id;
    const hrOut = await a.call(
      a.hr,
      'POST',
      `/api/v1/attendance/employees/${siti.employeeId}/days/${date}/clock-out`,
      { time: '16:00', reason: 'Dikonfirmasi atasan langsung' },
    );
    expect(hrOut.statusCode, hrOut.body).toBe(201);
    const instanceId = await instanceOf(id);
    const refused = await a.call(andi, 'POST', `/api/v1/approvals/${instanceId}/approve`, {
      step: 1,
    });
    expect(refused.statusCode).toBe(409);
    expect(problem(refused)).toMatchObject({
      code: 'CORRECTION_CONFLICT',
      detail:
        'Absensi pada hari itu sudah berubah sejak koreksi diajukan. Tolak koreksi ini, lalu minta ' +
        'pegawai tersebut mengajukan ulang.',
    });
    expect((await correctionRow(id))?.status).toBe('pending');
    const [instance] = await rows((tx) =>
      tx.select().from(approvalInstances).where(eq(approvalInstances.id, instanceId)),
    );
    expect(instance?.status).toBe('pending');
    expect((await eventsOf(siti, date)).filter((event) => event.correctionId === id)).toEqual([]);
    // The approver rejects it instead.
    const rejected = await a.call(andi, 'POST', `/api/v1/approvals/${instanceId}/reject`, {
      step: 1,
      reason: 'Sudah dicatat oleh HR',
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(await correctionRow(id)).toMatchObject({
      status: 'rejected',
      decisionNote: 'Sudah dicatat oleh HR',
      decidedBy: andi.userId,
    });
  });

  it('withdraws a pending correction, and keeps the handlers idempotent', async () => {
    const { fajar } = people;
    const date = pastWeekday(3);
    const created = await submit(fajar, {
      date,
      changes: [
        { action: 'add', kind: 'in', time: '08:00' },
        { action: 'add', kind: 'out', time: '17:00' },
      ],
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect(problem(await a.call(people.gita, 'POST', `${URL}/${id}/withdraw`)).code).toBe(
      'FORBIDDEN',
    );
    const withdrawn = await a.call(fajar, 'POST', `${URL}/${id}/withdraw`);
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    expect(withdrawn.json()).toMatchObject({ status: 'cancelled', can: { withdraw: false } });
    expect(problem(await a.call(fajar, 'POST', `${URL}/${id}/withdraw`)).code).toBe(
      'CORRECTION_NOT_PENDING',
    );

    const handler = app.get(AttendanceCorrectionApprovals);
    const ctx: ApprovalCallbackContext = {
      companyId: a.companyId,
      instanceId: await instanceOf(id),
      actor: { type: 'system' },
      occurredAt: new Date(),
    };
    const inTenant = <T>(fn: () => Promise<T>) =>
      asSystem(() => testDb.dbContext.withTenant(a.companyId, fn));
    // A repeated callback changes nothing; approving a cancelled correction is refused.
    await inTenant(() => handler.cancel(ctx, id));
    expect((await correctionRow(id))?.status).toBe('cancelled');
    expect(await sqlStateOrCode(inTenant(() => handler.approve(ctx, id)))).toBe(
      'CORRECTION_NOT_PENDING',
    );

    // An approved correction stays as it is when approved again.
    const approved = await correctionsOf(people.rina);
    const first = approved.find((row) => row.status === 'approved');
    expect(first).toBeDefined();
    const before = await rows((tx) =>
      tx
        .select({ id: attendanceEvents.id })
        .from(attendanceEvents)
        .where(eq(attendanceEvents.correctionId, first?.id ?? '')),
    );
    await inTenant(() => handler.approve({ ...ctx, instanceId: '' }, first?.id ?? ''));
    const rejectedId = (await rejectedOf(people.siti))?.id ?? '';
    await inTenant(() => handler.reject(ctx, rejectedId, 'lagi'));
    const after = await rows((tx) =>
      tx
        .select({ id: attendanceEvents.id })
        .from(attendanceEvents)
        .where(eq(attendanceEvents.correctionId, first?.id ?? '')),
    );
    expect(after).toEqual(before);
    expect((await rejectedOf(people.siti))?.decisionNote).toBe('Sudah dicatat oleh HR');
  });

  it('attaches a request attachment of mine and lets only readers download it', async () => {
    const { gita } = people;
    const date = pastWeekday(2);
    const [file] = await rows((tx) =>
      tx
        .insert(files)
        .values({
          companyId: a.companyId,
          ownerUserId: gita.userId,
          purpose: 'request_attachment',
          storageKey: `company/${a.companyId}/request_attachment/${randomUUID()}`,
          originalName: 'surat-tugas.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        })
        .returning({ id: files.id }),
    );
    const created = await submit(gita, {
      date,
      changes: [
        { action: 'add', kind: 'in', time: '08:00' },
        { action: 'add', kind: 'out', time: '17:00' },
      ],
      attachmentFileId: file?.id,
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect(created.json()).toMatchObject({
      attachment: { fileName: 'surat-tugas.pdf', mimeType: 'application/pdf' },
    });
    const url = await a.call(gita, 'GET', `${URL}/${id}/attachment`);
    expect(url.statusCode, url.body).toBe(200);
    expect(url.json()).toMatchObject({ fileName: 'surat-tugas.pdf' });
    expect((await a.call(andi, 'GET', `${URL}/${id}/attachment`)).statusCode).toBe(200);
    expect((await a.call(people.dewi, 'GET', `${URL}/${id}/attachment`)).statusCode).toBe(404);
    expect((await a.call(people.dewi, 'GET', `${URL}/${id}`)).statusCode).toBe(404);
    expect((await a.call(a.hr, 'GET', `${URL}/${id}`)).statusCode).toBe(200);
    const reused = await submit(gita, {
      date: pastWeekday(3),
      changes: [
        { action: 'add', kind: 'in', time: '08:00' },
        { action: 'add', kind: 'out', time: '17:00' },
      ],
      attachmentFileId: file?.id,
    });
    expect(problem(reused)).toMatchObject({
      code: 'ATTACHMENT_INVALID',
      errors: [{ path: 'attachmentFileId' }],
    });
  });
});

describe('the rules of a correction (ATT-12)', () => {
  it('answers every rule code, and replays a key', async () => {
    const { dewi } = people;
    const date = pastWeekday(3);
    const tooOld = await a.call(
      dewi,
      'POST',
      URL,
      {
        date: addDays(today, -10),
        changes: [{ action: 'add', kind: 'in', time: '08:00' }],
        reason: REASON,
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(tooOld.statusCode).toBe(422);
    expect(tooOld.json()).toMatchObject({
      code: 'CORRECTION_DATE_OUT_OF_WINDOW',
      earliestDate: addDays(today, -7),
    });
    expect(problem(await submit(dewi, { date: addDays(today, 1), changes: [] })).code).toBe(
      'CORRECTION_DATE_OUT_OF_WINDOW',
    );
    expect(problem(await submit(dewi, { date, changes: [] })).code).toBe('CORRECTION_NO_CHANGES');
    const unknown = await submit(dewi, {
      date,
      changes: [{ action: 'void', eventId: randomUUID() }],
    });
    expect(problem(unknown).code).toBe('CORRECTION_EVENT_INVALID');
    const sequence = await submit(dewi, {
      date,
      changes: [
        { action: 'add', kind: 'in', time: '06:00' },
        { action: 'add', kind: 'out', time: '23:30' },
        { action: 'add', kind: 'out', time: '23:45' },
      ],
    });
    expect(sequence.statusCode).toBe(422);
    expect(sequence.json()).toMatchObject({
      code: 'CORRECTION_SEQUENCE_INVALID',
      problems: ['alternation', 'shift_too_long'],
      errors: [
        { path: 'changes', code: 'alternation' },
        { path: 'changes', code: 'shift_too_long' },
      ],
    });
    const nextDayIn = await submit(dewi, {
      date,
      changes: [{ action: 'add', kind: 'in', time: '01:00', nextDay: true }],
    });
    expect(problem(nextDayIn).code).toBe('VALIDATION_FAILED');

    const key = randomUUID();
    const body = {
      date,
      changes: [
        { action: 'add', kind: 'in', time: '08:00' },
        { action: 'add', kind: 'out', time: '17:00' },
      ],
    };
    const first = await submit(dewi, body, key);
    expect(first.statusCode, first.body).toBe(201);
    const again = await submit(dewi, body, key);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    expect(problem(await submit(dewi, { ...body, reason: `${REASON}!` }, key)).code).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
    const pending = await submit(dewi, body);
    expect(pending.statusCode).toBe(409);
    expect(pending.json()).toMatchObject({
      code: 'CORRECTION_PENDING_EXISTS',
      correctionId: first.json<{ id: string }>().id,
    });
    const missingKey = await a.call(dewi, 'POST', URL, { ...body, reason: REASON });
    expect(problem(missingKey).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('counts pending and approved corrections against the monthly limit', async () => {
    const { eko } = people;
    // Two dates of one month inside the window.
    // Today's 00:05 is still in the future just after midnight: count from yesterday then.
    const base = localMinutesOf(ZONE, new Date()) < 15 ? addDays(today, -1) : today;
    const [earlier, later] = base.endsWith('-01')
      ? [addDays(base, -2), addDays(base, -1)]
      : [addDays(base, -1), base];
    await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', { correctionMonthlyLimit: 1 });
    try {
      const first = await submit(eko, {
        date: earlier,
        changes: [
          { action: 'add', kind: 'in', time: '00:10' },
          { action: 'add', kind: 'out', time: '00:20' },
        ],
      });
      expect(first.statusCode, first.body).toBe(201);
      const limited = await submit(eko, {
        date: later,
        changes: [{ action: 'add', kind: 'in', time: '00:05' }],
      });
      expect(limited.statusCode).toBe(422);
      expect(limited.json()).toMatchObject({ code: 'CORRECTION_LIMIT_REACHED', limit: 1 });
      const preview = await a.call(eko, 'POST', `${URL}/preview`, {
        date: later,
        changes: [{ action: 'add', kind: 'in', time: '00:05' }],
      });
      expect(preview.json<{ errors: { code: string }[] }>().errors[0]).toEqual({
        code: 'CORRECTION_LIMIT_REACHED',
        limit: 1,
      });
      await a.call(eko, 'POST', `${URL}/${first.json<{ id: string }>().id}/withdraw`);
    } finally {
      await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', { correctionMonthlyLimit: null });
    }
  });

  it('applies the permission matrix', async () => {
    const date = pastWeekday(4);
    const changes = [{ action: 'add', kind: 'in', time: '08:00' }];
    expect(problem(await a.call(a.hr, 'POST', `${URL}/preview`, { date, changes })).code).toBe(
      'FORBIDDEN',
    );
    expect(
      problem(await a.call({ token: superToken }, 'POST', `${URL}/preview`, { date, changes }))
        .code,
    ).toBe('NOT_AN_EMPLOYEE');
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
    expect(problem(await a.call(people.dewi, 'GET', URL)).code).toBe('FORBIDDEN');
    expect(
      problem(
        await a.call(
          people.dewi,
          'POST',
          `/api/v1/attendance/employees/${people.eko.employeeId}/days/${date}/corrections`,
          { changes, hrNote: 'Koreksi oleh HR untuk uji' },
          { 'idempotency-key': randomUUID() },
        ),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      problem(
        await a.call(
          people.dewi,
          'POST',
          `/api/v1/attendance/employees/${people.eko.employeeId}/days/${date}/corrections/preview`,
          { changes },
        ),
      ).code,
    ).toBe('FORBIDDEN');
    const list = await a.call(a.hr, 'GET', `${URL}?status=approved`);
    expect(list.statusCode, list.body).toBe(200);
    expect(
      list.json<{ data: { status: string }[] }>().data.every((row) => row.status === 'approved'),
    ).toBe(true);
    const byName = await a.call(a.hr, 'GET', `${URL}?q=Rina`);
    expect(byName.json<{ data: { employee: { fullName: string } }[] }>().data).not.toHaveLength(0);
    expect(
      byName
        .json<{ data: { employee: { fullName: string } }[] }>()
        .data.every((row) => row.employee.fullName === 'Rina Wijaya'),
    ).toBe(true);
    expect(
      problem(await a.call(a.hr, 'GET', `${URL}?from=${addDays(today, -200)}&to=${today}`)).code,
    ).toBe('DATE_RANGE_TOO_LONG');
    const mine = await a.call(people.budi, 'GET', '/api/v1/me/attendance/corrections');
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json<{ data: { employee: { id: string } }[] }>().data).toHaveLength(1);
    expect(mine.json()).toMatchObject({ data: [{ employee: { id: people.budi.employeeId } }] });
    expect(problem(await a.call(a.hr, 'GET', '/api/v1/me/attendance/corrections')).code).toBe(
      'NOT_AN_EMPLOYEE',
    );
  });
});

describe('HR corrections and active events (ATT-12)', () => {
  it('applies an HR correction at once, without an instance, and tells the employee', async () => {
    const { rina } = people;
    const date = pastWeekday(3);
    await clock(rina, 'in', instant(date, '08:10'));
    await compute(rina, date);
    const key = randomUUID();
    const body = {
      changes: [{ action: 'add', kind: 'out', time: '17:10' }],
      hrNote: 'Dikonfirmasi atasan, lupa absen pulang',
    };
    const path = `/api/v1/attendance/employees/${rina.employeeId}/days/${date}/corrections`;
    const applied = await a.call(a.hr, 'POST', path, body, { 'idempotency-key': key });
    expect(applied.statusCode, applied.body).toBe(201);
    const id = applied.json<{ id: string }>().id;
    expect(applied.json()).toMatchObject({
      status: 'approved',
      origin: 'hr',
      approval: null,
      decisionNote: body.hrNote,
      decidedBy: { userId: a.hr.id },
    });
    expect(await instanceOf(id)).toBe('');
    const [day] = await rows((tx) =>
      tx
        .select()
        .from(attendanceDays)
        .where(
          and(eq(attendanceDays.employeeId, rina.employeeId), eq(attendanceDays.localDate, date)),
        ),
    );
    expect(day).toMatchObject({ status: 'present' });
    expect(day?.flags).toContain('correction');
    const added = (await eventsOf(rina, date)).find((event) => event.correctionId === id);
    expect(added).toMatchObject({ source: 'correction', createdBy: a.hr.id });
    const notes = await notificationsOf(app, rina.userId, 'attendance.correction.applied');
    expect(notes.map((note) => note.payload)).toContainEqual({ correctionId: id, date });
    const again = await a.call(a.hr, 'POST', path, body, { 'idempotency-key': key });
    expect(again.statusCode).toBe(200);
    expect(again.json<{ id: string }>().id).toBe(id);
    expect(
      problem(
        await a.call(
          a.hr,
          'POST',
          path,
          { ...body, hrNote: `${body.hrNote}.` },
          {
            'idempotency-key': key,
          },
        ),
      ).code,
    ).toBe('IDEMPOTENCY_KEY_REUSED');
    const audit = await rows((tx) =>
      tx
        .select({ action: auditLogs.action, actorUserId: auditLogs.actorUserId })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'attendance_correction'), eq(auditLogs.entityId, id))),
    );
    expect(audit).toEqual([{ action: 'apply', actorUserId: a.hr.id }]);
  });

  it('previews an HR correction by HR’s rules: no window or monthly limit, a pending one allowed', async () => {
    type Preview = { errors: { code: string }[] };
    const hana = await hireEmployee(app, testDb, a, {
      fullName: 'Hana Permata',
      managerEmployeeId: andi.employeeId,
    });
    await a.call(hana, 'POST', '/api/v1/attendance/consent', { version: 1 });
    const hrPreview = (employeeId: string, date: string, changes: unknown[]) =>
      a.call(
        a.hr,
        'POST',
        `/api/v1/attendance/employees/${employeeId}/days/${date}/corrections/preview`,
        { changes },
      );
    const ownPreview = (date: string, changes: unknown[]) =>
      a.call(hana, 'POST', `${URL}/preview`, { date, changes });
    const day = [
      { action: 'add', kind: 'in', time: '08:00' },
      { action: 'add', kind: 'out', time: '17:00' },
    ];

    // Outside the employee's window, inside the employment.
    const old = pastWeekday(8);
    expect((await ownPreview(old, day)).json<Preview>().errors).toEqual([
      { code: 'CORRECTION_DATE_OUT_OF_WINDOW', earliestDate: addDays(today, -7) },
    ]);
    const hrOld = await hrPreview(hana.employeeId, old, day);
    expect(hrOld.statusCode, hrOld.body).toBe(200);
    expect(hrOld.json()).toMatchObject({
      date: old,
      timezone: ZONE,
      before: { events: [] },
      after: {
        status: 'present',
        events: [
          { kind: 'in', change: 'add', source: 'correction' },
          { kind: 'out', change: 'add', source: 'correction' },
        ],
      },
      errors: [],
    });
    // A date after today stays out of reach, from the join date on.
    expect(
      (await hrPreview(hana.employeeId, addDays(today, 1), day)).json<Preview>().errors[0],
    ).toEqual({ code: 'CORRECTION_DATE_OUT_OF_WINDOW', earliestDate: '2025-01-06' });
    // The sequence rules apply, one entry per problem.
    const sequence = await hrPreview(hana.employeeId, old, [
      { action: 'add', kind: 'in', time: '06:00' },
      { action: 'add', kind: 'out', time: '23:30' },
      { action: 'add', kind: 'out', time: '23:45' },
    ]);
    expect(sequence.json<Preview>().errors).toEqual([
      { code: 'CORRECTION_SEQUENCE_INVALID', problem: 'alternation' },
      { code: 'CORRECTION_SEQUENCE_INVALID', problem: 'shift_too_long' },
    ]);

    // A pending correction of the day and the monthly limit hold back the employee only.
    // Today's 00:05 is still in the future just after midnight: count from yesterday then.
    const base = localMinutesOf(ZONE, new Date()) < 15 ? addDays(today, -1) : today;
    const [earlier, later] = base.endsWith('-01')
      ? [addDays(base, -2), addDays(base, -1)]
      : [addDays(base, -1), base];
    const early = [
      { action: 'add', kind: 'in', time: '00:30' },
      { action: 'add', kind: 'out', time: '00:40' },
    ];
    await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', { correctionMonthlyLimit: 1 });
    let pendingId = '';
    try {
      const pending = await submit(hana, {
        date: earlier,
        changes: [
          { action: 'add', kind: 'in', time: '00:10' },
          { action: 'add', kind: 'out', time: '00:20' },
        ],
      });
      expect(pending.statusCode, pending.body).toBe(201);
      pendingId = pending.json<{ id: string }>().id;
      expect(
        (await ownPreview(earlier, early)).json<Preview>().errors.map((error) => error.code),
      ).toEqual(['CORRECTION_PENDING_EXISTS', 'CORRECTION_LIMIT_REACHED']);
      expect((await hrPreview(hana.employeeId, earlier, early)).json<Preview>().errors).toEqual([]);
      const laterChanges = [
        { action: 'add', kind: 'in', time: '00:05' },
        { action: 'add', kind: 'out', time: '00:08' },
      ];
      expect(
        (await ownPreview(later, laterChanges)).json<Preview>().errors.map((error) => error.code),
      ).toEqual(['CORRECTION_LIMIT_REACHED']);
      expect(
        (await hrPreview(hana.employeeId, later, laterChanges)).json<Preview>().errors,
      ).toEqual([]);
    } finally {
      await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', { correctionMonthlyLimit: null });
      if (pendingId !== '') {
        await a.call(hana, 'POST', `${URL}/${pendingId}/withdraw`);
      }
    }

    // Reads only: the employee's own correction is the only one.
    const stored = await rows((tx) =>
      tx
        .select({ origin: attendanceCorrections.origin })
        .from(attendanceCorrections)
        .where(eq(attendanceCorrections.employeeId, hana.employeeId)),
    );
    expect(stored).toEqual([{ origin: 'self' }]);

    // An employee of another company, or none at all.
    const other = await setUpCompanyViaApi(app, testDb, superToken);
    const stranger = await hireEmployee(app, testDb, other, { fullName: 'Orang Lain' });
    for (const id of [stranger.employeeId, randomUUID()]) {
      const missing = await hrPreview(id, old, day);
      expect(missing.statusCode).toBe(404);
      expect(problem(missing).code).toBe('NOT_FOUND');
    }
  });

  it('ignores voided events in the open clock-in, the alternation check and the daily limit', async () => {
    const { eko, dewi } = people;
    // The open clock-in: once voided, a clock-out is refused and a clock-in accepted.
    const opened = await clock(eko, 'in', new Date(Date.now() - 2 * 3_600_000));
    const date = opened.event.row.localDate;
    const hrPath = (person: Hired) =>
      `/api/v1/attendance/employees/${person.employeeId}/days/${date}/corrections`;
    const voided = await a.call(
      a.hr,
      'POST',
      hrPath(eko),
      {
        changes: [{ action: 'void', eventId: opened.event.row.id }],
        hrNote: 'Absen masuk tidak sengaja, dibatalkan',
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(voided.statusCode, voided.body).toBe(201);
    const event = (kind: 'in' | 'out', person: Hired) =>
      a.call(
        person,
        'POST',
        '/api/v1/attendance/events',
        { kind, location: NEAR, deviceTime: new Date().toISOString() },
        { 'idempotency-key': randomUUID() },
      );
    expect(problem(await event('out', eko)).code).toBe('NOT_CLOCKED_IN');
    expect((await event('in', eko)).statusCode).toBe(201);

    // The daily limit: twenty events of the day, then two voided.
    const day = localDateOf(ZONE, new Date());
    const start = Date.now() - 30 * 60_000;
    const inserted = await rows(async (tx) => {
      const ids: string[] = [];
      for (let index = 0; index < 20; index += 1) {
        const [row] = await tx
          .insert(attendanceEvents)
          .values({
            companyId: a.companyId,
            employeeId: dewi.employeeId,
            kind: index % 2 === 0 ? 'in' : 'out',
            occurredAt: new Date(start + index * 60_000),
            localDate: day,
            timezone: ZONE,
            flags: [],
            idempotencyKey: `limit-${uniqueSuffix()}`,
            requestHash: randomBytes(32),
          })
          .returning({ id: attendanceEvents.id });
        ids.push(row?.id ?? '');
      }
      return ids;
    });
    expect(problem(await event('in', dewi)).code).toBe('DAILY_EVENT_LIMIT');
    const freed = await a.call(
      a.hr,
      'POST',
      `/api/v1/attendance/employees/${dewi.employeeId}/days/${day}/corrections`,
      {
        changes: inserted.slice(-2).map((eventId) => ({ action: 'void', eventId })),
        hrNote: 'Absen ganda dari perangkat lama',
      },
      { 'idempotency-key': randomUUID() },
    );
    expect(freed.statusCode, freed.body).toBe(201);
    expect((await event('in', dewi)).statusCode).toBe(201);

    // erp_app may only read and insert voids.
    await rows(async (tx) => {
      const [row] = await tx
        .select()
        .from(attendanceEventVoids)
        .where(eq(attendanceEventVoids.employeeId, dewi.employeeId))
        .limit(1);
      const byId = eq(attendanceEventVoids.id, row?.id ?? '');
      await tx.execute(sql.raw('savepoint probe'));
      expect(
        await sqlStateOf(tx.update(attendanceEventVoids).set({ reason: 'Diubah' }).where(byId)),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      await tx.execute(sql.raw('rollback to savepoint probe'));
      expect(await sqlStateOf(tx.delete(attendanceEventVoids).where(byId))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
      await tx.execute(sql.raw('rollback to savepoint probe'));
      expect(await sqlStateOf(tx.delete(attendanceCorrections).where(sql`true`))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
      await tx.execute(sql.raw('rollback to savepoint probe'));
    });
  });
});

describe('attendance_corrections and attendance_event_voids (tenant tables)', () => {
  async function insertEmployee(companyId: string, tx: Transaction): Promise<string> {
    const user = await insertUser(tx);
    const [row] = await tx
      .insert(employees)
      .values({
        companyId,
        userId: user.id,
        employeeNo: `E-${uniqueSuffix(6)}`,
        employmentType: 'permanent',
        workArrangement: 'office',
        joinDate: '2026-01-05',
      })
      .returning({ id: employees.id });
    return row?.id ?? '';
  }

  async function insertCorrection(
    companyId: string,
    tx: Transaction,
    employeeId?: string,
  ): Promise<string> {
    const [row] = await tx
      .insert(attendanceCorrections)
      .values({
        companyId,
        employeeId: employeeId ?? (await insertEmployee(companyId, tx)),
        localDate: '2026-12-01',
        timezone: ZONE,
        changes: [{ action: 'add', kind: 'out', time: '17:00', nextDay: false }],
        reason: REASON,
        idempotencyKey: `key-${uniqueSuffix()}`,
        requestHash: randomBytes(32),
      })
      .returning({ id: attendanceCorrections.id });
    return row?.id ?? '';
  }

  it('isolates corrections between companies', async () => {
    await expectTenantIsolation(testDb, attendanceCorrections, (companyId, tx) =>
      insertCorrection(companyId, tx),
    );
  });

  it('isolates voids between companies', async () => {
    await expectTenantIsolation(testDb, attendanceEventVoids, async (companyId, tx) => {
      const employeeId = await insertEmployee(companyId, tx);
      const correctionId = await insertCorrection(companyId, tx, employeeId);
      const [event] = await tx
        .insert(attendanceEvents)
        .values({
          companyId,
          employeeId,
          kind: 'in',
          occurredAt: new Date(),
          localDate: '2026-12-01',
          timezone: ZONE,
          flags: [],
          idempotencyKey: `key-${uniqueSuffix()}`,
          requestHash: randomBytes(32),
        })
        .returning({ id: attendanceEvents.id });
      const [row] = await tx
        .insert(attendanceEventVoids)
        .values({
          companyId,
          employeeId,
          eventId: event?.id ?? '',
          correctionId,
          reason: REASON,
        })
        .returning({ id: attendanceEventVoids.id });
      return row?.id ?? '';
    });
  });
});

async function correctionsOf(person: Hired) {
  return rows((tx) =>
    tx
      .select()
      .from(attendanceCorrections)
      .where(eq(attendanceCorrections.employeeId, person.employeeId)),
  );
}

async function rejectedOf(person: Hired) {
  return (await correctionsOf(person)).find((row) => row.status === 'rejected');
}

async function sqlStateOrCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof ProblemException) {
      return error.problem.code;
    }
    throw error;
  }
}

import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, isoWeekdayOf, localDateOf } from '../../../src/attendance/time/local-time';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import {
  approvalInstances,
  files,
  leaveCancellations,
  leaveLedger,
  leaveRequestDays,
  leaveRequests,
  leaveSettings,
  leaveTypes,
} from '../../../src/db/schema';
import { LeaveLedgerService } from '../../../src/leave/ledger/leave-ledger.service';
import { leaveYearOf } from '../../../src/leave/policies/policy-rules';
import { LeaveRecountService } from '../../../src/leave/requests/leave-recount.service';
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
import { sqlStateOf } from '../../support/pg';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;
const today = localDateOf('Asia/Jakarta', new Date());

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

/** The Monday at least `days` days from today. */
function monday(days: number): string {
  let date = addDays(today, days);
  while (isoWeekdayOf(date) !== 1) {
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
}

async function setup(openingDays = 10): Promise<Setup> {
  const company = await setUpCompanyViaApi(app, testDb, superToken);
  const andi = await hireEmployee(app, testDb, company, { fullName: 'Andi Pratama' });
  const budi = await hireEmployee(app, testDb, company, {
    fullName: 'Budi Santoso',
    managerEmployeeId: andi.employeeId,
    joinDate: '2024-01-08',
  });
  const annual = await asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, async (tx) => {
      await tx
        .update(leaveSettings)
        .set({ leaveStartDate: addDays(today, -200) })
        .where(eq(leaveSettings.companyId, company.companyId));
      const [type] = await tx
        .select({ id: leaveTypes.id })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.companyId, company.companyId), eq(leaveTypes.code, 'ANNUAL')));
      return type?.id ?? '';
    }),
  );
  await adjust(company, budi, annual, openingDays, 'opening');
  return { company, andi, budi, annual };
}

async function adjust(
  company: CompanyFixture,
  person: Hired,
  typeId: string,
  days: number,
  key: string,
) {
  const year = leaveYearOf(today, 'calendar', '2024-01-08');
  await asSystem(() =>
    app.get(DbContext).withTenant(company.companyId, () =>
      app.get(LeaveLedgerService).append(company.companyId, [
        {
          employeeId: person.employeeId,
          leaveTypeId: typeId,
          period: year,
          entryType: 'adjustment',
          days,
          effectiveDate: today,
          reasonCode: 'correction',
          note: 'Penyesuaian uji coba',
          key: `${key}:${randomUUID()}`,
        },
      ]),
    ),
  );
}

const submit = (s: Setup, body: Record<string, unknown>, key: string = randomUUID()) =>
  s.company.call(
    s.budi,
    'POST',
    '/api/v1/leave-requests',
    { leaveTypeId: s.annual, reason: 'Liburan keluarga', ...body },
    { 'idempotency-key': key },
  );

const rows = <T>(
  companyId: string,
  fn: (tx: Parameters<Parameters<TestDb['dbContext']['withTenant']>[1]>[0]) => Promise<T>,
) => asSystem(() => testDb.dbContext.withTenant(companyId, fn));

describe('requesting leave (LEV-04)', () => {
  it('previews and submits the same days, and the approval writes the usage', async () => {
    const s = await setup();
    const start = monday(10);
    const range = { startDate: start, endDate: addDays(start, 6) };
    const preview = await s.company.call(s.budi, 'POST', '/api/v1/leave-requests/preview', {
      leaveTypeId: s.annual,
      ...range,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ daysCount: 5, errors: [] });
    const created = await submit(s, range);
    expect(created.statusCode, created.body).toBe(201);
    const request = created.json<{
      id: string;
      daysCount: number;
      status: string;
      approval: { pendingApprovers: { fullName: string }[] };
    }>();
    expect(request).toMatchObject({
      daysCount: 5,
      status: 'pending',
      approval: { pendingApprovers: [{ fullName: 'Andi Pratama' }] },
    });
    const instance = await rows(s.company.companyId, (tx) =>
      tx.select().from(approvalInstances).where(eq(approvalInstances.requestId, request.id)),
    );
    const approved = await s.company.call(
      s.andi,
      'POST',
      `/api/v1/approvals/${instance[0]?.id}/approve`,
      { step: 1 },
    );
    expect(approved.statusCode, approved.body).toBe(200);
    const detail = await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${request.id}`);
    expect(detail.json()).toMatchObject({
      status: 'approved',
      periods: [{ days: -5 }],
      can: { requestCancellation: true },
    });
    const usage = await rows(s.company.companyId, (tx) =>
      tx.select().from(leaveLedger).where(eq(leaveLedger.leaveRequestId, request.id)),
    );
    expect(usage.map((row) => [row.entryType, row.days, row.reasonCode])).toEqual([
      ['usage', -5, 'approval'],
    ]);
  });

  it('replays the same key, refuses a reused key and requires one', async () => {
    const s = await setup();
    const start = monday(10);
    const key = randomUUID();
    const first = await submit(s, { startDate: start, endDate: start }, key);
    const again = await submit(s, { startDate: start, endDate: start }, key);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    expect(
      problem(await submit(s, { startDate: addDays(start, 1), endDate: addDays(start, 1) }, key))
        .code,
    ).toBe('IDEMPOTENCY_KEY_REUSED');
    const missing = await s.company.call(s.budi, 'POST', '/api/v1/leave-requests', {
      leaveTypeId: s.annual,
      startDate: start,
      endDate: start,
      reason: 'Tanpa kunci',
    });
    expect(problem(missing).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('refuses overlaps, also when two requests race', async () => {
    const s = await setup();
    const start = monday(10);
    await submit(s, { startDate: start, endDate: addDays(start, 1) });
    const overlap = await submit(s, { startDate: addDays(start, 1), endDate: addDays(start, 2) });
    expect(overlap.statusCode).toBe(409);
    expect(overlap.json()).toMatchObject({
      code: 'LEAVE_OVERLAP',
      conflicts: [{ date: addDays(start, 1) }],
    });
    const next = monday(20);
    const raced = await Promise.all([
      submit(s, { startDate: next, endDate: next }),
      submit(s, { startDate: next, endDate: next }),
    ]);
    expect(raced.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it('checks the rules: notice, balance, half day, type availability', async () => {
    const s = await setup(2);
    // The first working day from today: always closer than the 3 days of notice.
    let soon = today;
    while (isoWeekdayOf(soon) > 5) {
      soon = addDays(soon, 1);
    }
    expect(problem(await submit(s, { startDate: soon, endDate: soon })).code).toBe(
      'LEAVE_NOTICE_TOO_SHORT',
    );
    const start = monday(10);
    const short = await submit(s, { startDate: start, endDate: addDays(start, 2) });
    expect(short.json()).toMatchObject({
      code: 'LEAVE_BALANCE_INSUFFICIENT',
      available: 2,
      requested: 3,
    });
    const half = await submit(s, { startDate: start, endDate: start, halfDayPart: 'first_half' });
    expect(half.statusCode, half.body).toBe(201);
    expect(half.json()).toMatchObject({ daysCount: 0.5 });
    const afternoon = await submit(s, {
      startDate: start,
      endDate: start,
      halfDayPart: 'second_half',
    });
    expect(afternoon.statusCode).toBe(201);
    const outsider = await s.company.call(
      s.company.outsider,
      'POST',
      '/api/v1/leave-requests/preview',
      { leaveTypeId: s.annual, startDate: start, endDate: start },
    );
    expect(outsider.statusCode).toBe(403);
  });

  it('approves at once when every step is skipped', async () => {
    const s = await setup();
    await s.company.call(s.company.admin, 'PUT', '/api/v1/approval-flows/leave_request', {
      steps: [{ resolver: { type: 'user', userId: s.budi.userId } }],
      skipRepeatedApprover: true,
    });
    const start = monday(10);
    const created = await submit(s, { startDate: start, endDate: start });
    expect(created.json()).toMatchObject({ status: 'approved', periods: [{ days: -1 }] });
  });
});

describe('the leave lifecycle (LEV-05)', () => {
  it('refuses an approval the balance no longer covers, and rolls the decision back', async () => {
    const s = await setup(3);
    const start = monday(10);
    const created = await submit(s, { startDate: start, endDate: addDays(start, 2) });
    const id = created.json<{ id: string; approval: { id: string } }>();
    await adjust(s.company, s.budi, s.annual, -2, 'drop');
    const refused = await s.company.call(
      s.andi,
      'POST',
      `/api/v1/approvals/${id.approval.id}/approve`,
      { step: 1 },
    );
    expect(refused.statusCode).toBe(409);
    expect(problem(refused)).toMatchObject({
      code: 'LEAVE_BALANCE_INSUFFICIENT',
      detail:
        'Saldo cuti sudah tidak cukup untuk cuti ini. Tolak pengajuan ini, atau minta HR menyesuaikan saldonya.',
    });
    const after = await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${id.id}`);
    expect(after.json()).toMatchObject({ status: 'pending', approval: { status: 'pending' } });
  });

  it('ends the same way when withdrawn from leave or from the approvals inbox', async () => {
    const s = await setup();
    const one = (await submit(s, { startDate: monday(10), endDate: monday(10) })).json<{
      id: string;
      approval: { id: string };
    }>();
    const two = (await submit(s, { startDate: monday(20), endDate: monday(20) })).json<{
      id: string;
      approval: { id: string };
    }>();
    const fromLeave = await s.company.call(
      s.budi,
      'POST',
      `/api/v1/leave-requests/${one.id}/withdraw`,
    );
    expect(fromLeave.json()).toMatchObject({ status: 'cancelled', cancelKind: 'withdrawn' });
    await s.company.call(s.budi, 'POST', `/api/v1/approvals/${two.approval.id}/withdraw`);
    const fromInbox = await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${two.id}`);
    expect(fromInbox.json()).toMatchObject({
      status: 'cancelled',
      cancelKind: 'withdrawn',
      days: [{ active: false }],
    });
    const notMine = await s.company.call(
      s.andi,
      'POST',
      `/api/v1/leave-requests/${two.id}/withdraw`,
    );
    expect(notMine.statusCode).toBe(403);
  });

  it('cancels an approved leave through approval and returns its days', async () => {
    const s = await setup();
    const start = monday(10);
    const created = (await submit(s, { startDate: start, endDate: addDays(start, 1) })).json<{
      id: string;
      approval: { id: string };
    }>();
    await s.company.call(s.andi, 'POST', `/api/v1/approvals/${created.approval.id}/approve`, {
      step: 1,
    });
    const cancellation = await s.company.call(
      s.budi,
      'POST',
      `/api/v1/leave-requests/${created.id}/cancellations`,
      { reason: 'Rencana batal' },
      { 'idempotency-key': randomUUID() },
    );
    expect(cancellation.statusCode, cancellation.body).toBe(201);
    const second = await s.company.call(
      s.budi,
      'POST',
      `/api/v1/leave-requests/${created.id}/cancellations`,
      { reason: 'Rencana batal' },
      { 'idempotency-key': randomUUID() },
    );
    expect(problem(second).code).toBe('LEAVE_CANCELLATION_PENDING');
    const instance = cancellation.json<{ approval: { id: string } }>().approval.id;
    await s.company.call(s.andi, 'POST', `/api/v1/approvals/${instance}/approve`, { step: 1 });
    const detail = await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${created.id}`);
    expect(detail.json()).toMatchObject({
      status: 'cancelled',
      cancelKind: 'cancellation_approved',
      cancellation: { status: 'approved' },
    });
    const ledger = await rows(s.company.companyId, (tx) =>
      tx.select().from(leaveLedger).where(eq(leaveLedger.leaveRequestId, created.id)),
    );
    expect(ledger.reduce((sum, row) => sum + row.days, 0)).toBe(0);
  });

  it('recounts an approved leave when a holiday is added inside it', async () => {
    const s = await setup();
    const start = monday(10);
    const created = (await submit(s, { startDate: start, endDate: addDays(start, 2) })).json<{
      id: string;
      approval: { id: string };
    }>();
    await s.company.call(s.andi, 'POST', `/api/v1/approvals/${created.approval.id}/approve`, {
      step: 1,
    });
    const holiday = await s.company.call(s.company.admin, 'POST', '/api/v1/holidays', {
      name: 'Libur perusahaan',
      startDate: addDays(start, 1),
    });
    expect(holiday.statusCode, holiday.body).toBe(201);
    await asSystem(() =>
      app.get(LeaveRecountService).run({
        companyId: s.company.companyId,
        employeeIds: 'all',
        from: start,
        to: addDays(start, 2),
      }),
    );
    const detail = await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${created.id}`);
    expect(detail.json()).toMatchObject({ daysCount: 2, periods: [{ days: -2 }] });
    expect(await notificationsOf(app, s.budi.userId, 'leave.request.recounted')).toHaveLength(1);
  });

  it('frees the days after a new employment end date', async () => {
    const s = await setup();
    const start = monday(10);
    const created = (await submit(s, { startDate: start, endDate: addDays(start, 2) })).json<{
      id: string;
      approval: { id: string };
    }>();
    await s.company.call(s.andi, 'POST', `/api/v1/approvals/${created.approval.id}/approve`, {
      step: 1,
    });
    const ended = await s.company.call(
      s.company.hr,
      'POST',
      `/api/v1/employees/${s.budi.employeeId}/end`,
      { endDate: start, endReason: 'resigned' },
    );
    expect(ended.statusCode, ended.body).toBe(200);
    await asSystem(() =>
      app.get(LeaveRecountService).run({
        companyId: s.company.companyId,
        employeeIds: [s.budi.employeeId],
        from: start,
        to: null,
      }),
    );
    const [request] = await rows(s.company.companyId, (tx) =>
      tx.select().from(leaveRequests).where(eq(leaveRequests.id, created.id)),
    );
    expect(request?.daysCount).toBe(1);
    const freed = await rows(s.company.companyId, (tx) =>
      tx
        .select()
        .from(leaveRequestDays)
        .where(
          and(eq(leaveRequestDays.leaveRequestId, created.id), eq(leaveRequestDays.active, false)),
        ),
    );
    expect(freed.map((day) => day.freedReason)).toEqual(['employment_ended', 'employment_ended']);
  });
});

describe('who may read a request and its attachment (LEV-04, LEV-05)', () => {
  it('shows a request to the requester, its approvers and HR only, and keeps attachments off the file URL', async () => {
    const s = await setup();
    const created = (await submit(s, { startDate: monday(10), endDate: monday(10) })).json<{
      id: string;
    }>();
    const colleague = await hireEmployee(app, testDb, s.company);
    expect(
      (await s.company.call(colleague, 'GET', `/api/v1/leave-requests/${created.id}`)).statusCode,
    ).toBe(404);
    expect(
      (await s.company.call(s.andi, 'GET', `/api/v1/leave-requests/${created.id}`)).statusCode,
    ).toBe(200);
    expect(
      (await s.company.call(s.company.hr, 'GET', `/api/v1/leave-requests/${created.id}`))
        .statusCode,
    ).toBe(200);
    expect(
      (await s.company.call(s.budi, 'GET', `/api/v1/leave-requests/${created.id}/attachment`))
        .statusCode,
    ).toBe(404);
    const [file] = await rows(s.company.companyId, (tx) =>
      tx
        .insert(files)
        .values({
          companyId: s.company.companyId,
          ownerUserId: s.budi.userId,
          purpose: 'request_attachment',
          storageKey: `company/${s.company.companyId}/request_attachment/${randomUUID()}`,
          originalName: 'surat.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        })
        .returning({ id: files.id }),
    );
    const url = await s.company.call(s.budi, 'GET', `/api/v1/files/${file?.id}/url`);
    expect(url.statusCode).toBe(404);
  });

  it('answers 404 for the attachment to a colleague who cannot read the request (OPS-05)', async () => {
    const s = await setup();
    const created = (await submit(s, { startDate: monday(10), endDate: monday(10) })).json<{
      id: string;
    }>();
    await rows(s.company.companyId, async (tx) => {
      const [file] = await tx
        .insert(files)
        .values({
          companyId: s.company.companyId,
          ownerUserId: s.budi.userId,
          purpose: 'request_attachment',
          storageKey: `company/${s.company.companyId}/request_attachment/${randomUUID()}`,
          originalName: 'surat.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        })
        .returning({ id: files.id });
      return tx
        .update(leaveRequests)
        .set({ attachmentFileId: file?.id ?? null })
        .where(eq(leaveRequests.id, created.id))
        .returning({ id: leaveRequests.id });
    });
    const path = `/api/v1/leave-requests/${created.id}/attachment`;
    const colleague = await hireEmployee(app, testDb, s.company);
    expect((await s.company.call(colleague, 'GET', path)).statusCode).toBe(404);
    expect((await s.company.call(s.budi, 'GET', path)).statusCode).toBe(200);
  });

  it('isolates requests, days and cancellations between companies', async () => {
    const s = await setup();
    const other = await setUpCompanyViaApi(app, testDb, superToken);
    const created = (await submit(s, { startDate: monday(10), endDate: monday(10) })).json<{
      id: string;
    }>();
    for (const table of [leaveRequests, leaveRequestDays, leaveCancellations]) {
      const seen = await rows(other.companyId, (tx) =>
        tx
          .select({ companyId: table.companyId })
          .from(table)
          .where(eq(table.companyId, s.company.companyId)),
      );
      expect(seen).toEqual([]);
    }
    const forged = rows(other.companyId, (tx) =>
      tx
        .update(leaveRequests)
        .set({ status: 'approved' })
        .where(eq(leaveRequests.id, created.id))
        .returning({ id: leaveRequests.id }),
    );
    expect(await forged).toEqual([]);
    expect(
      await sqlStateOf(
        rows(other.companyId, (tx) =>
          tx.delete(leaveRequests).where(eq(leaveRequests.id, created.id)),
        ),
      ),
    ).toBe('42501');
  });
});

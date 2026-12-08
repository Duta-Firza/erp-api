import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { approvalInstances, companyRoleAssignments } from '../../../src/db/schema';
import { asSession, createApiTestApp, insertUserWithPassword, signIn } from '../../support/api';
import { registerTestHandler, submitTest, type TestRequestHandler } from '../../support/approvals';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let handler: TestRequestHandler;
let superToken: string;

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  handler = registerTestHandler(app);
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

interface Team {
  readonly company: CompanyFixture;
  readonly andi: Hired;
  readonly siti: Hired;
  readonly budi: Hired;
  readonly dewi: Hired;
}

async function team(): Promise<Team> {
  const company = await setUpCompanyViaApi(app, testDb, superToken);
  const andi = await hireEmployee(app, testDb, company, { fullName: 'Andi Pratama' });
  const siti = await hireEmployee(app, testDb, company, {
    fullName: 'Siti Rahayu',
    managerEmployeeId: andi.employeeId,
  });
  const dewi = await hireEmployee(app, testDb, company, {
    fullName: 'Dewi Lestari',
    managerEmployeeId: andi.employeeId,
  });
  const budi = await hireEmployee(app, testDb, company, {
    fullName: 'Budi Santoso',
    managerEmployeeId: siti.employeeId,
  });
  return { company, andi, siti, budi, dewi };
}

type ListBody = {
  data: {
    id: string;
    requester: { fullName: string };
    card: { title: string };
    myAction: unknown;
  }[];
  nextCursor: string | null;
};

describe('the inbox (APR-02)', () => {
  it('lists my pending steps oldest first, my decisions newest first, with one describe per page', async () => {
    const { company, andi, siti, dewi } = await team();
    const first = await submitTest(app, company.companyId, siti);
    const second = await submitTest(app, company.companyId, dewi);
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .update(approvalInstances)
          .set({ stepStartedAt: new Date(Date.now() - 3 * 24 * 3600_000) })
          .where(eq(approvalInstances.id, second.id)),
      ),
    );
    handler.describeCalls.length = 0;
    const pending = await company.call(andi, 'GET', '/api/v1/approvals/inbox');
    expect(pending.statusCode, pending.body).toBe(200);
    const body = pending.json<ListBody>();
    expect(body.data.map((item) => item.id)).toEqual([second.id, first.id]);
    expect(body.data[0]).toMatchObject({
      requester: { fullName: 'Dewi Lestari' },
      card: { title: 'Pengajuan uji', facts: [{ label: 'Relasi', value: 'approver' }] },
      totalSteps: 1,
      step: 1,
    });
    expect(handler.describeCalls).toHaveLength(1);
    expect(handler.describeCalls[0]?.ids).toHaveLength(2);

    const searched = await company.call(andi, 'GET', '/api/v1/approvals/inbox?q=siti');
    expect(searched.json<ListBody>().data.map((item) => item.id)).toEqual([first.id]);
    const paged = await company.call(andi, 'GET', '/api/v1/approvals/inbox?limit=1');
    const cursor = paged.json<ListBody>().nextCursor;
    const next = await company.call(
      andi,
      'GET',
      `/api/v1/approvals/inbox?limit=1&cursor=${cursor}`,
    );
    expect(next.json<ListBody>().data.map((item) => item.id)).toEqual([first.id]);

    await company.call(andi, 'POST', `/api/v1/approvals/${first.id}/approve`, { step: 1 });
    await company.call(andi, 'POST', `/api/v1/approvals/${second.id}/reject`, {
      step: 1,
      reason: 'Tanggal bentrok',
    });
    const decided = await company.call(andi, 'GET', '/api/v1/approvals/inbox?view=decided');
    expect(decided.json<ListBody>().data.map((item) => [item.id, item.myAction])).toEqual([
      [second.id, expect.objectContaining({ action: 'reject', reason: 'Tanggal bentrok' })],
      [first.id, expect.objectContaining({ action: 'approve' })],
    ]);
    expect(
      (await company.call(andi, 'GET', '/api/v1/approvals/inbox')).json<ListBody>().data,
    ).toEqual([]);
  });

  it('counts pending steps by type and tells who can approve', async () => {
    const { company, andi, siti, budi } = await team();
    await submitTest(app, company.companyId, siti);
    const summary = (who: { token: string }) =>
      company.call(who, 'GET', '/api/v1/approvals/summary').then((r) => r.json());
    expect(await summary(andi)).toEqual({
      pending: 1,
      byType: [{ requestType: 'test_request', count: 1 }],
      canApprove: true,
    });
    // Siti has a direct report (Budi); Budi has nothing; HR reads every approval.
    expect(await summary(siti)).toMatchObject({ pending: 0, canApprove: true });
    expect(await summary(budi)).toMatchObject({ pending: 0, canApprove: false });
    expect(await summary(company.hr)).toMatchObject({ canApprove: true });

    // A named-user slot in a flow makes Budi an approver.
    await company.call(company.admin, 'PUT', '/api/v1/approval-flows/test_request', {
      steps: [{ resolver: { type: 'user', userId: budi.userId } }],
      skipRepeatedApprover: true,
    });
    expect(await summary(budi)).toMatchObject({ canApprove: true });
    const me = await asSession(app, budi.token, { method: 'GET', url: '/api/v1/me' });
    expect(
      me
        .json<{ companies: { id: string; canApprove: boolean }[] }>()
        .companies.find((item) => item.id === company.companyId),
    ).toMatchObject({ canApprove: true });
  });
});

describe('bulk approval (APR-02)', () => {
  it('approves each item on its own and reports failures in my language', async () => {
    const { company, andi, siti, dewi } = await team();
    const ok = await submitTest(app, company.companyId, siti);
    const done = await submitTest(app, company.companyId, dewi);
    const refused = await submitTest(app, company.companyId, siti);
    handler.refuse.add(refused.requestId);
    await company.call(andi, 'POST', `/api/v1/approvals/${done.id}/approve`, { step: 1 });
    const response = await company.call(andi, 'POST', '/api/v1/approvals/bulk-approve', {
      items: [
        { id: ok.id, step: 1 },
        { id: done.id, step: 1 },
        { id: refused.id, step: 1 },
      ],
      note: 'Disetujui massal',
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      results: [
        { id: ok.id, result: 'approved', code: null, detail: null },
        {
          id: done.id,
          result: 'failed',
          code: 'APPROVAL_ALREADY_DECIDED',
          detail: 'Pengajuan ini sudah diputuskan.',
        },
        {
          id: refused.id,
          result: 'failed',
          code: 'TEST_REFUSED',
          detail: 'The test module refuses this approval.',
        },
      ],
    });
    expect(handler.callsFor(ok.requestId)).toHaveLength(1);
  });

  it('fails the items of a caller who is not their approver, and keeps them out of the inbox (OPS-05)', async () => {
    const { company, andi, siti, dewi } = await team();
    const request = await submitTest(app, company.companyId, siti);
    const response = await company.call(dewi, 'POST', '/api/v1/approvals/bulk-approve', {
      items: [{ id: request.id, step: 1 }],
    });
    expect(response.statusCode, response.body).toBe(200);
    const [result] = response.json<{ results: { result: string; code: string }[] }>().results;
    expect(result?.result).toBe('failed');
    expect(result?.code).toBe('NOT_FOUND');
    expect(handler.callsFor(request.requestId)).toEqual([]);
    const inbox = await company.call(dewi, 'GET', '/api/v1/approvals/inbox');
    expect(inbox.json<ListBody>().data.map((item) => item.id)).not.toContain(request.id);
    const approverInbox = await company.call(andi, 'GET', '/api/v1/approvals/inbox');
    expect(approverInbox.json<ListBody>().data.map((item) => item.id)).toContain(request.id);
  });

  it('takes at most 50 items', async () => {
    const { company, andi } = await team();
    const items = Array.from({ length: 51 }, () => ({ id: crypto.randomUUID(), step: 1 }));
    const response = await company.call(andi, 'POST', '/api/v1/approvals/bulk-approve', { items });
    expect(response.statusCode).toBe(422);
    expect(problemSchema.parse(response.json()).code).toBe('VALIDATION_FAILED');
  });
});

describe('lists for requesters and admins (APR-02)', () => {
  it('lists my own requests with their waiting-for line, and every request for admins', async () => {
    const { company, andi, siti, budi } = await team();
    const mine = await submitTest(app, company.companyId, budi);
    await submitTest(app, company.companyId, siti);
    const list = await company.call(budi, 'GET', '/api/v1/approvals/mine');
    const body = list.json<{ data: { id: string; pendingApprovers: { fullName: string }[] }[] }>();
    expect(body.data).toEqual([
      expect.objectContaining({
        id: mine.id,
        pendingApprovers: [{ userId: siti.userId, fullName: 'Siti Rahayu' }],
      }),
    ]);
    const forbidden = await company.call(budi, 'GET', '/api/v1/approvals');
    expect(forbidden.statusCode).toBe(403);
    const all = await company.call(company.hr, 'GET', '/api/v1/approvals?status=pending');
    expect(all.json<{ data: unknown[] }>().data).toHaveLength(2);
    const stuck = await company.call(company.hr, 'GET', '/api/v1/approvals?waitingDays=3');
    expect(stuck.json<{ data: unknown[] }>().data).toEqual([]);
    const unassigned = await company.call(
      company.hr,
      'GET',
      '/api/v1/approvals?needsAssignment=true',
    );
    expect(unassigned.json<{ data: unknown[] }>().data).toEqual([]);
    expect(andi).toBeDefined();
  });

  it('counts pending steps in each company I can open, through the self context', async () => {
    const a = await team();
    const b = await setUpCompanyViaApi(app, testDb, superToken);
    // Andi is also HR Admin of company B, where a request waits for the HR fallback.
    const bWorker = await hireEmployee(app, testDb, b, { fullName: 'Pekerja B' });
    const bRole = await grantCompanyRole(testDb, b.companyId, a.andi.userId, 'hr_admin');
    await asSystem(() =>
      testDb.dbContext.withTenant(b.companyId, (tx) =>
        tx.delete(companyRoleAssignments).where(eq(companyRoleAssignments.userId, b.hr.id)),
      ),
    );
    await submitTest(app, a.company.companyId, a.siti);
    await submitTest(app, b.companyId, bWorker);
    const summary = await asSession(app, a.andi.token, {
      method: 'GET',
      url: '/api/v1/me/approvals/summary',
    });
    expect(summary.statusCode, summary.body).toBe(200);
    expect(summary.json<{ companyId: string; pending: number }[]>()).toEqual(
      expect.arrayContaining([
        { companyId: a.company.companyId, pending: 1 },
        { companyId: b.companyId, pending: 1 },
      ]),
    );
    // Without the role, company B can no longer be opened: its count disappears.
    await asSystem(() =>
      testDb.dbContext.withTenant(b.companyId, (tx) =>
        tx.delete(companyRoleAssignments).where(eq(companyRoleAssignments.id, bRole)),
      ),
    );
    const after = await asSession(app, a.andi.token, {
      method: 'GET',
      url: '/api/v1/me/approvals/summary',
    });
    expect(after.json()).toEqual([{ companyId: a.company.companyId, pending: 1 }]);
    // Company B's requests never appear in company A's lists.
    const inbox = await a.company.call(a.andi, 'GET', '/api/v1/approvals/inbox');
    expect(inbox.json<ListBody>().data).toHaveLength(1);
  });
});

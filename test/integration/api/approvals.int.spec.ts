import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalEngineService } from '../../../src/approvals/engine/approval-engine.service';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import {
  approvalActions,
  approvalAssignees,
  approvalFlows,
  approvalInstances,
  companyRoleAssignments,
  roles,
} from '../../../src/db/schema';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  actionsOf,
  notificationsOf,
  pendingAssignees,
  registerTestHandler,
  submitTest,
  type TestRequestHandler,
} from '../../support/approvals';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import {
  asSystem,
  asUser,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { sqlStateOf } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let handler: TestRequestHandler;
let superToken: string;
let superAdminId: string;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  handler = registerTestHandler(app);
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdminId = admin.id;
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
}

/** A company with the manager tree Andi → Siti → Budi. */
async function team(): Promise<Team> {
  const company = await setUpCompanyViaApi(app, testDb, superToken);
  const andi = await hireEmployee(app, testDb, company, { fullName: 'Andi Pratama' });
  const siti = await hireEmployee(app, testDb, company, {
    fullName: 'Siti Rahayu',
    managerEmployeeId: andi.employeeId,
  });
  const budi = await hireEmployee(app, testDb, company, {
    fullName: 'Budi Santoso',
    managerEmployeeId: siti.employeeId,
  });
  return { company, andi, siti, budi };
}

async function setFlow(company: CompanyFixture, steps: unknown[], skipRepeatedApprover = true) {
  const response = await company.call(company.admin, 'PUT', '/api/v1/approval-flows/test_request', {
    steps,
    skipRepeatedApprover,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}

function instanceRow(companyId: string, id: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, async (tx) => {
      const [row] = await tx.select().from(approvalInstances).where(eq(approvalInstances.id, id));
      return row;
    }),
  );
}

describe('the approval flows (APR-01)', () => {
  it('lists the registered types with the built-in default, saves, resets and audits', async () => {
    const { company } = await team();
    const types = await company.call(company.outsider, 'GET', '/api/v1/approval-request-types');
    expect(types.statusCode).toBe(403);
    const list = await company.call(company.hr, 'GET', '/api/v1/approval-flows');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toContainEqual(
      expect.objectContaining({
        requestType: 'test_request',
        isDefault: true,
        steps: [{ resolver: { type: 'direct_manager' }, label: 'Atasan langsung' }],
        warnings: [],
      }),
    );
    const saved = await setFlow(company, [
      { resolver: { type: 'direct_manager' } },
      { resolver: { type: 'role', role: 'hr_admin' } },
    ]);
    expect(saved.json()).toMatchObject({
      isDefault: false,
      steps: [{ label: 'Atasan langsung' }, { label: 'HR Admin' }],
    });
    const reset = await company.call(
      company.hr,
      'POST',
      '/api/v1/approval-flows/test_request/reset',
    );
    expect(reset.json()).toMatchObject({ isDefault: true });
  });

  it('refuses invalid flows with field errors', async () => {
    const { company } = await team();
    const response = await company.call(
      company.admin,
      'PUT',
      '/api/v1/approval-flows/test_request',
      {
        steps: [
          { resolver: { type: 'position', positionId: randomUUID() } },
          { resolver: { type: 'user', userId: company.outsider.id } },
          { resolver: { type: 'user', userId: company.outsider.id } },
        ],
        skipRepeatedApprover: true,
      },
    );
    expect(response.statusCode).toBe(422);
    expect(problem(response).errors?.map((error) => [error.path, error.code])).toEqual([
      ['steps.2.resolver', 'duplicate_step'],
      ['steps.0.resolver.positionId', 'position_not_found'],
      ['steps.1.resolver.userId', 'user_not_member'],
      ['steps.2.resolver.userId', 'user_not_member'],
    ]);
    const level = await company.call(company.admin, 'PUT', '/api/v1/approval-flows/test_request', {
      steps: [{ resolver: { type: 'manager_level_n', level: 11 } }],
      skipRepeatedApprover: true,
    });
    expect(level.statusCode).toBe(422);
    const unknown = await company.call(company.admin, 'GET', '/api/v1/approval-flows/nope');
    expect(unknown.statusCode).toBe(404);
    const employee = await hireEmployee(app, testDb, company);
    const forbidden = await company.call(employee, 'PUT', '/api/v1/approval-flows/test_request', {
      steps: [{ resolver: { type: 'direct_manager' } }],
      skipRepeatedApprover: true,
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('tries a flow on an employee: manager, fallback and self skip', async () => {
    const { company, andi, budi } = await team();
    const preview = await company.call(
      company.admin,
      'POST',
      '/api/v1/approval-flows/test_request/preview',
      {
        employeeId: budi.employeeId,
        steps: [
          { resolver: { type: 'direct_manager' } },
          { resolver: { type: 'manager_level_n', level: 2 } },
          { resolver: { type: 'manager_level_n', level: 3 } },
        ],
      },
    );
    expect(preview.statusCode, preview.body).toBe(200);
    const steps = preview.json<{
      steps: { outcome: string; source: string | null; approvers: { fullName: string }[] }[];
    }>().steps;
    expect(
      steps.map((step) => [step.outcome, step.source, step.approvers.map((a) => a.fullName)]),
    ).toEqual([
      ['approvers', 'resolver', ['Siti Rahayu']],
      ['approvers', 'resolver', ['Andi Pratama']],
      ['approvers', 'fallback_hr_admin', ['Hr Admin']],
    ]);
    const self = await company.call(
      company.admin,
      'POST',
      '/api/v1/approval-flows/test_request/preview',
      {
        employeeId: andi.employeeId,
      },
    );
    expect(self.json<{ steps: { outcome: string; source: string }[] }>().steps).toEqual([
      expect.objectContaining({ outcome: 'approvers', source: 'fallback_hr_admin' }),
    ]);
  });
});

describe('deciding (APR-01)', () => {
  it('runs a two-step approval end to end with notifications and the handler in the decision', async () => {
    const { company, siti, budi } = await team();
    await setFlow(company, [
      { resolver: { type: 'direct_manager' } },
      { resolver: { type: 'role', role: 'hr_admin' } },
    ]);
    const submitted = await submitTest(app, company.companyId, budi);
    expect(submitted).toMatchObject({
      status: 'pending',
      currentStep: 1,
      totalSteps: 2,
      pendingApprovers: [{ userId: siti.userId, fullName: 'Siti Rahayu' }],
    });
    const requested = await notificationsOf(app, siti.userId, 'approval.requested');
    expect(requested[0]?.payload).toMatchObject({
      instanceId: submitted.id,
      requesterName: 'Budi Santoso',
      title: 'Pengajuan uji',
      period: { from: '2026-12-10', to: '2026-12-12' },
    });

    const outsider = await company.call(
      company.hr,
      'POST',
      `/api/v1/approvals/${submitted.id}/approve`,
      {
        step: 1,
      },
    );
    expect(outsider.statusCode).toBe(403);
    expect(problem(outsider).code).toBe('APPROVAL_NOT_APPROVER');

    const first = await company.call(siti, 'POST', `/api/v1/approvals/${submitted.id}/approve`, {
      step: 1,
      note: 'Silakan',
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      currentStep: 2,
      pendingApprovers: [{ userId: company.hr.id }],
    });
    expect(handler.callsFor(submitted.requestId)).toEqual([]);

    const second = await company.call(
      company.hr,
      'POST',
      `/api/v1/approvals/${submitted.id}/approve`,
      {
        step: 2,
      },
    );
    expect(second.json()).toMatchObject({ status: 'approved', currentStep: null });
    expect(handler.callsFor(submitted.requestId)).toEqual([
      expect.objectContaining({
        kind: 'approved',
        context: expect.objectContaining({ actor: { type: 'user', userId: company.hr.id } }),
      }),
    ]);
    expect(await notificationsOf(app, budi.userId, 'approval.decided')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ outcome: 'approved' }) }),
    ]);

    const late = await company.call(siti, 'POST', `/api/v1/approvals/${submitted.id}/approve`, {
      step: 1,
    });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({
      code: 'APPROVAL_ALREADY_DECIDED',
      approvalStatus: 'approved',
      decidedBy: { fullName: 'Hr Admin' },
    });

    const detail = await company.call(budi, 'GET', `/api/v1/approvals/${submitted.id}`);
    expect(detail.json()).toMatchObject({
      status: 'approved',
      card: { title: 'Pengajuan uji', facts: [{ label: 'Relasi', value: 'requester' }] },
      steps: [{ status: 'approved' }, { status: 'approved' }],
      can: { approve: false, withdraw: false, reassign: false },
    });
    expect(detail.json<{ history: { action: string }[] }>().history.map((h) => h.action)).toEqual([
      'submit',
      'approve',
      'approve',
    ]);
    const hidden = await company.call(company.outsider, 'GET', `/api/v1/approvals/${submitted.id}`);
    expect(hidden.statusCode).toBe(403);
    const colleague = await hireEmployee(app, testDb, company);
    expect(
      (await company.call(colleague, 'GET', `/api/v1/approvals/${submitted.id}`)).statusCode,
    ).toBe(404);
  });

  it('rejects with a reason, and rolls back a decision the handler refuses', async () => {
    const { company, siti, budi } = await team();
    const rejected = await submitTest(app, company.companyId, budi);
    const short = await company.call(siti, 'POST', `/api/v1/approvals/${rejected.id}/reject`, {
      step: 1,
      reason: 'no',
    });
    expect(short.statusCode).toBe(422);
    // OPS-05 permission review: someone who is not the step's approver cannot reject it.
    const notApprover = await company.call(
      company.hr,
      'POST',
      `/api/v1/approvals/${rejected.id}/reject`,
      { step: 1, reason: 'Bukan giliranku' },
    );
    expect(notApprover.statusCode).toBe(403);
    expect(problem(notApprover).code).toBe('APPROVAL_NOT_APPROVER');
    const colleague = await hireEmployee(app, testDb, company);
    const hidden = await company.call(
      colleague,
      'POST',
      `/api/v1/approvals/${rejected.id}/reject`,
      {
        step: 1,
        reason: 'Bukan urusanku',
      },
    );
    expect(hidden.statusCode).toBe(404);
    const done = await company.call(siti, 'POST', `/api/v1/approvals/${rejected.id}/reject`, {
      step: 1,
      reason: 'Tanggal bentrok',
    });
    expect(done.json()).toMatchObject({ status: 'rejected' });
    expect(handler.callsFor(rejected.requestId)).toEqual([
      expect.objectContaining({ kind: 'rejected', reason: 'Tanggal bentrok' }),
    ]);

    const refused = await submitTest(app, company.companyId, budi);
    handler.refuse.add(refused.requestId);
    const before = await actionsOf(app, company.companyId, refused.id);
    const decided = await notificationsOf(app, budi.userId, 'approval.decided');
    const response = await company.call(siti, 'POST', `/api/v1/approvals/${refused.id}/approve`, {
      step: 1,
    });
    expect(response.statusCode).toBe(409);
    expect(problem(response).code).toBe('TEST_REFUSED');
    expect(await instanceRow(company.companyId, refused.id)).toMatchObject({
      status: 'pending',
      currentStep: 1,
    });
    expect(await pendingAssignees(app, company.companyId, refused.id)).toEqual([siti.userId]);
    expect(await actionsOf(app, company.companyId, refused.id)).toEqual(before);
    expect(await notificationsOf(app, budi.userId, 'approval.decided')).toEqual(decided);
  });

  it('lets exactly one of two parallel approvers win, and an approval race a withdrawal', async () => {
    const { company, budi } = await team();
    await setFlow(company, [{ resolver: { type: 'role', role: 'hr_admin' } }]);
    const second = await insertUserWithPassword(testDb.db, { fullName: 'Hr Dua' });
    await grantCompanyRole(testDb, company.companyId, second.id, 'hr_admin');
    const secondToken = { token: await signIn(app, second.email) };
    const submitted = await submitTest(app, company.companyId, budi);
    const results = await Promise.all([
      company.call(company.hr, 'POST', `/api/v1/approvals/${submitted.id}/approve`, { step: 1 }),
      company.call(secondToken, 'POST', `/api/v1/approvals/${submitted.id}/approve`, { step: 1 }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(handler.callsFor(submitted.requestId)).toHaveLength(1);

    const raced = await submitTest(app, company.companyId, budi);
    const race = await Promise.all([
      company.call(company.hr, 'POST', `/api/v1/approvals/${raced.id}/approve`, { step: 1 }),
      company.call(budi, 'POST', `/api/v1/approvals/${raced.id}/withdraw`),
    ]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(handler.callsFor(raced.requestId)).toHaveLength(1);
  });

  it('withdraws for the requester only, and never twice', async () => {
    const { company, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    const notMine = await company.call(siti, 'POST', `/api/v1/approvals/${submitted.id}/withdraw`);
    expect(problem(notMine).code).toBe('APPROVAL_NOT_REQUESTER');
    const withdrawn = await company.call(
      budi,
      'POST',
      `/api/v1/approvals/${submitted.id}/withdraw`,
    );
    expect(withdrawn.json()).toMatchObject({ status: 'cancelled' });
    expect(handler.callsFor(submitted.requestId)).toEqual([
      expect.objectContaining({
        kind: 'cancelled',
        context: expect.objectContaining({ cancelReason: 'withdrawn' }),
      }),
    ]);
    expect(await notificationsOf(app, siti.userId, 'approval.cancelled')).toHaveLength(1);
    const again = await company.call(budi, 'POST', `/api/v1/approvals/${submitted.id}/withdraw`);
    expect(problem(again).code).toBe('APPROVAL_ALREADY_DECIDED');
  });

  it('answers 409 APPROVAL_PENDING_EXISTS for a second submit of the same request', async () => {
    const { company, budi } = await team();
    const requestId = randomUUID();
    await submitTest(app, company.companyId, budi, requestId);
    await expect(submitTest(app, company.companyId, budi, requestId)).rejects.toMatchObject({
      problem: expect.objectContaining({ code: 'APPROVAL_PENDING_EXISTS' }),
    });
  });
});

describe('participants (APR-01)', () => {
  it('finds the instances a user takes part in with one call, as isParticipant does', async () => {
    const { company, andi, siti, budi } = await team();
    await setFlow(company, [
      { resolver: { type: 'direct_manager' } },
      { resolver: { type: 'role', role: 'hr_admin' } },
    ]);
    const first = await submitTest(app, company.companyId, budi);
    const second = await submitTest(app, company.companyId, budi);
    const approved = await company.call(siti, 'POST', `/api/v1/approvals/${first.id}/approve`, {
      step: 1,
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const other = await team();
    const elsewhere = await submitTest(app, other.company.companyId, other.budi);
    const ids = [first.id, second.id, elsewhere.id, randomUUID()];
    const check = (userId: string, instanceIds: readonly string[] = ids) =>
      asUser(userId, () =>
        app.get(DbContext).withTenant(company.companyId, async () => {
          const engine = app.get(ApprovalEngineService);
          const each: string[] = [];
          for (const id of instanceIds) {
            if (await engine.isParticipant(id, userId)) {
              each.push(id);
            }
          }
          return {
            batch: [...(await engine.participantIn(instanceIds, userId))].sort(),
            each: each.sort(),
          };
        }),
      );
    const both = [first.id, second.id].sort();
    // Siti approved step 1 of the first and waits on the second; HR waits on step 2 of the first.
    expect(await check(siti.userId)).toEqual({ batch: both, each: both });
    expect(await check(company.hr.id)).toEqual({ batch: [first.id], each: [first.id] });
    // The requester and an outsider take no part, and another company's instance is not seen.
    expect(await check(budi.userId)).toEqual({ batch: [], each: [] });
    expect(await check(andi.userId)).toEqual({ batch: [], each: [] });
    expect(await check(other.siti.userId)).toEqual({ batch: [], each: [] });
    expect(await check(siti.userId, [])).toEqual({ batch: [], each: [] });
  });
});

describe('skips (APR-01)', () => {
  it('approves during submit when every step is skipped', async () => {
    const { company, andi } = await team();
    await company.call(company.admin, 'POST', '/api/v1/role-assignments', {
      userId: andi.userId,
      roleCode: 'hr_admin',
    });
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, async (tx) => {
        const [role] = await tx
          .select({ id: roles.id })
          .from(roles)
          .where(eq(roles.code, 'hr_admin'));
        await tx
          .delete(companyRoleAssignments)
          .where(
            and(
              eq(companyRoleAssignments.companyId, company.companyId),
              eq(companyRoleAssignments.userId, company.hr.id),
              eq(companyRoleAssignments.roleId, role?.id ?? ''),
            ),
          );
      }),
    );
    await setFlow(company, [{ resolver: { type: 'role', role: 'hr_admin' } }]);
    const submitted = await submitTest(app, company.companyId, andi);
    expect(submitted).toMatchObject({ status: 'approved', currentStep: null });
    expect(handler.callsFor(submitted.requestId)).toEqual([
      expect.objectContaining({
        kind: 'approved',
        context: expect.objectContaining({ actor: { type: 'system' } }),
      }),
    ]);
    expect(
      (await actionsOf(app, company.companyId, submitted.id)).map((a) => [a.action, a.reasonCode]),
    ).toEqual([
      ['submit', null],
      ['skip', 'self'],
    ]);
  });

  it('skips a step whose approver already approved an earlier one', async () => {
    const { company, siti, budi } = await team();
    await setFlow(company, [
      { resolver: { type: 'direct_manager' } },
      { resolver: { type: 'user', userId: siti.userId } },
    ]);
    const submitted = await submitTest(app, company.companyId, budi);
    const response = await company.call(siti, 'POST', `/api/v1/approvals/${submitted.id}/approve`, {
      step: 1,
    });
    expect(response.json()).toMatchObject({ status: 'approved' });
    expect(
      (await actionsOf(app, company.companyId, submitted.id)).map((a) => [a.action, a.reasonCode]),
    ).toEqual([
      ['submit', null],
      ['approve', null],
      ['skip', 'already_approved'],
    ]);
  });

  it('waits with needs_assignment when nobody can approve, until the nightly check finds an admin', async () => {
    const { company, andi } = await team();
    // Andi has no manager; the company loses its HR Admin and Company Admin (without the hooks).
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .delete(companyRoleAssignments)
          .where(eq(companyRoleAssignments.companyId, company.companyId)),
      ),
    );
    const submitted = await submitTest(app, company.companyId, andi);
    expect(submitted).toMatchObject({
      status: 'pending',
      needsAssignment: true,
      pendingApprovers: [],
    });
    expect(await notificationsOf(app, superAdminId, 'approval.unassigned')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          companyId: company.companyId,
          payload: expect.objectContaining({ instanceId: submitted.id }),
        }),
      ]),
    );
    const [role] = await testDb.db
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.code, 'hr_admin'));
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx.insert(companyRoleAssignments).values({
          companyId: company.companyId,
          userId: company.hr.id,
          roleId: role?.id ?? '',
        }),
      ),
    );
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, () =>
        app.get(ApprovalEngineService).verifyCompany(company.companyId),
      ),
    );
    expect(await instanceRow(company.companyId, submitted.id)).toMatchObject({
      needsAssignment: false,
    });
    expect(await pendingAssignees(app, company.companyId, submitted.id)).toEqual([company.hr.id]);
  });
});

describe('re-resolution (APR-01)', () => {
  it('follows a manager change, keeps a manual reassignment, and cancels when the requester leaves', async () => {
    const { company, andi, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    expect(await pendingAssignees(app, company.companyId, submitted.id)).toEqual([siti.userId]);
    const moved = await company.call(company.hr, 'PATCH', `/api/v1/employees/${budi.employeeId}`, {
      managerEmployeeId: andi.employeeId,
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(await pendingAssignees(app, company.companyId, submitted.id)).toEqual([andi.userId]);
    const reassign = (await actionsOf(app, company.companyId, submitted.id)).at(-1);
    expect(reassign).toMatchObject({
      action: 'reassign',
      actorType: 'system',
      reasonCode: 'manager_changed',
      metadata: { from: [siti.userId], to: [andi.userId] },
    });
    expect(await notificationsOf(app, andi.userId, 'approval.requested')).toHaveLength(1);

    // A manual reassignment is left alone by later changes.
    const manual = await company.call(
      company.hr,
      'POST',
      `/api/v1/approvals/${submitted.id}/reassign`,
      {
        step: 1,
        userIds: [company.admin.id],
        reason: 'Atasan sedang cuti',
      },
    );
    expect(manual.statusCode, manual.body).toBe(200);
    await company.call(company.hr, 'PATCH', `/api/v1/employees/${budi.employeeId}`, {
      managerEmployeeId: siti.employeeId,
    });
    expect(await pendingAssignees(app, company.companyId, submitted.id)).toEqual([
      company.admin.id,
    ]);

    const self = await company.call(
      company.hr,
      'POST',
      `/api/v1/approvals/${submitted.id}/reassign`,
      {
        step: 1,
        userIds: [budi.userId],
        reason: 'Coba sendiri',
      },
    );
    expect(problem(self).code).toBe('REASSIGN_TARGET_INVALID');
    const forbidden = await company.call(
      siti,
      'POST',
      `/api/v1/approvals/${submitted.id}/reassign`,
      {
        step: 1,
        userIds: [company.admin.id],
        reason: 'Tidak boleh',
      },
    );
    expect(forbidden.statusCode).toBe(403);

    const ended = await company.call(
      company.hr,
      'POST',
      `/api/v1/employees/${budi.employeeId}/end`,
      {
        endDate: '2025-02-01',
        endReason: 'resigned',
      },
    );
    expect(ended.statusCode, ended.body).toBe(200);
    expect(await instanceRow(company.companyId, submitted.id)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'requester_left',
    });
    expect(handler.callsFor(submitted.requestId)).toEqual([
      expect.objectContaining({
        kind: 'cancelled',
        context: expect.objectContaining({
          actor: { type: 'system' },
          cancelReason: 'requester_left',
        }),
      }),
    ]);
  });

  it('moves a step on when its approver leaves, a role is removed or a position is assigned', async () => {
    const { company, andi, siti, budi } = await team();
    const first = await submitTest(app, company.companyId, budi);
    const ended = await company.call(
      company.hr,
      'POST',
      `/api/v1/employees/${siti.employeeId}/end`,
      {
        endDate: '2025-02-01',
        endReason: 'resigned',
        reassignReportsTo: andi.employeeId,
      },
    );
    expect(ended.statusCode, ended.body).toBe(200);
    expect(await pendingAssignees(app, company.companyId, first.id)).toEqual([andi.userId]);

    // A role step falls back to the Company Admins once the HR role is removed.
    await setFlow(company, [{ resolver: { type: 'role', role: 'hr_admin' } }]);
    const second = await submitTest(app, company.companyId, budi);
    expect(await pendingAssignees(app, company.companyId, second.id)).toEqual([company.hr.id]);
    const assignments = await company.call(
      company.admin,
      'GET',
      `/api/v1/role-assignments?roleCode=hr_admin`,
    );
    const hrAssignment = assignments
      .json<{ data: { user: { id: string }; roles: { id: string }[] }[] }>()
      .data.find((item) => item.user.id === company.hr.id)?.roles[0]?.id;
    const removed = await company.call(
      company.admin,
      'DELETE',
      `/api/v1/role-assignments/${hrAssignment}`,
    );
    expect(removed.statusCode, removed.body).toBe(204);
    expect(await pendingAssignees(app, company.companyId, second.id)).toEqual([company.admin.id]);
    expect((await actionsOf(app, company.companyId, second.id)).at(-1)).toMatchObject({
      reasonCode: 'role_changed',
    });

    // A position step gains the new holder.
    const position = await company.call(company.admin, 'POST', '/api/v1/positions', {
      code: 'SPV',
      title: 'Supervisor',
    });
    expect(position.statusCode, position.body).toBe(201);
    const positionId = position.json<{ id: string }>().id;
    await setFlow(company, [{ resolver: { type: 'position', positionId } }]);
    const third = await submitTest(app, company.companyId, budi);
    expect(await pendingAssignees(app, company.companyId, third.id)).toEqual([company.admin.id]);
    const assigned = await company.call(
      company.admin,
      'POST',
      `/api/v1/employees/${andi.employeeId}/positions`,
      {
        positionId,
        isPrimary: true,
        startDate: '2025-01-06',
      },
    );
    expect(assigned.statusCode, assigned.body).toBe(201);
    expect(await pendingAssignees(app, company.companyId, third.id)).toEqual([andi.userId]);
  });

  it('keeps pending instances on their snapshot when the flow changes', async () => {
    const { company, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    await setFlow(company, [
      { resolver: { type: 'role', role: 'hr_admin' } },
      { resolver: { type: 'role', role: 'company_admin' } },
    ]);
    const response = await company.call(siti, 'POST', `/api/v1/approvals/${submitted.id}/approve`, {
      step: 1,
    });
    expect(response.json()).toMatchObject({ status: 'approved', totalSteps: 1 });
  });
});

describe('approvals across companies (APR-01)', () => {
  it('keeps a request in its own company, and the four tables isolated', async () => {
    const a = await team();
    const b = await setUpCompanyViaApi(app, testDb, superToken);
    const submitted = await submitTest(app, a.company.companyId, a.budi);
    const otherCompany = await b.call(a.siti, 'GET', `/api/v1/approvals/${submitted.id}`);
    expect(otherCompany.statusCode).toBe(403);
    const asAdminOfB = await b.call(b.admin, 'GET', `/api/v1/approvals/${submitted.id}`);
    expect(asAdminOfB.statusCode).toBe(404);
  });

  it('isolates approval flows (isolation suite)', async () => {
    await expectTenantIsolation(testDb, approvalFlows, async (companyId, tx) => {
      const [row] = await tx
        .insert(approvalFlows)
        .values({
          companyId,
          requestType: 'test_request',
          steps: [{ resolver: { type: 'direct_manager' } }],
        })
        .returning({ id: approvalFlows.id });
      return row?.id ?? '';
    });
  });
});

describe('approval tables RLS (APR-01)', () => {
  async function seeded() {
    const { company, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    return { company, siti, budi, submitted };
  }

  it('reads assignees through self_read only for the person', async () => {
    const { company, siti, budi, submitted } = await seeded();
    const own = (userId: string) =>
      testDb.dbContext.withSelf(
        (tx) =>
          tx
            .select({ id: approvalAssignees.id })
            .from(approvalAssignees)
            .where(eq(approvalAssignees.instanceId, submitted.id)),
        { userId },
      );
    expect(await asSystem(() => own(siti.userId))).toHaveLength(1);
    expect(await asSystem(() => own(budi.userId))).toEqual([]);
    const tenantRead = await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .select({ id: approvalAssignees.id })
          .from(approvalAssignees)
          .where(eq(approvalAssignees.instanceId, submitted.id)),
      ),
    );
    expect(tenantRead).toHaveLength(1);
  });

  it('keeps approval_actions append-only', async () => {
    const { company, submitted } = await seeded();
    const update = asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .update(approvalActions)
          .set({ reason: 'forged' })
          .where(eq(approvalActions.instanceId, submitted.id)),
      ),
    );
    expect(await sqlStateOf(update)).toBe('42501');
    const remove = asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx.delete(approvalActions).where(eq(approvalActions.instanceId, submitted.id)),
      ),
    );
    expect(await sqlStateOf(remove)).toBe('42501');
  });

  it('isolates instances, assignees and actions between companies', async () => {
    const { submitted, company } = await seeded();
    // Rows of company A are invisible from another company's context.
    const other = await setUpCompanyViaApi(app, testDb, superToken);
    for (const table of [approvalInstances, approvalAssignees, approvalActions]) {
      const fromA = await asSystem(() =>
        testDb.dbContext.withTenant(company.companyId, (tx) =>
          tx
            .select({ companyId: table.companyId })
            .from(table)
            .where(eq(table.companyId, company.companyId)),
        ),
      );
      expect(fromA.length).toBeGreaterThan(0);
      const fromB = await asSystem(() =>
        testDb.dbContext.withTenant(other.companyId, (tx) =>
          tx
            .select({ companyId: table.companyId })
            .from(table)
            .where(eq(table.companyId, company.companyId)),
        ),
      );
      expect(fromB).toEqual([]);
    }
    const forged = asSystem(() =>
      testDb.dbContext.withTenant(other.companyId, (tx) =>
        tx.insert(approvalActions).values({
          companyId: company.companyId,
          instanceId: submitted.id,
          action: 'skip',
          actorType: 'system',
        }),
      ),
    );
    expect(await sqlStateOf(forged)).toBe('42501');
  });
});

describe('reminders and disabled approvers (APR-01)', () => {
  it('reminds each approver once a day of steps waiting over 24 hours', async () => {
    const { company, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .update(approvalInstances)
          .set({ stepStartedAt: new Date(Date.now() - 25 * 3600_000) })
          .where(eq(approvalInstances.id, submitted.id)),
      ),
    );
    const remind = () =>
      asSystem(() =>
        testDb.dbContext.withTenant(company.companyId, () =>
          app.get(ApprovalEngineService).remindCompany(company.companyId, '2026-12-03'),
        ),
      );
    expect(await remind()).toBe(1);
    await remind();
    const reminders = await notificationsOf(app, siti.userId, 'approval.reminder');
    expect(reminders).toEqual([
      expect.objectContaining({ inApp: false, payload: { count: 1, date: '2026-12-03' } }),
    ]);
  });

  it('moves the step of a disabled approver to the fallback', async () => {
    const { company, siti, budi } = await team();
    const submitted = await submitTest(app, company.companyId, budi);
    const disabled = await asSession(app, superToken, {
      method: 'POST',
      url: `/api/v1/group/users/${siti.userId}/disable`,
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    // The worker's job re-resolves every company with the person's pending steps.
    await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, () =>
        app.get(ApprovalEngineService).reResolveCompany(company.companyId, 'approver_left'),
      ),
    );
    expect(await pendingAssignees(app, company.companyId, submitted.id)).toEqual([company.hr.id]);
  });
});

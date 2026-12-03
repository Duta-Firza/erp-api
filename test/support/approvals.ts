import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { ApprovalEngineService } from '../../src/approvals/engine/approval-engine.service';
import {
  type ApprovalCallbackContext,
  type ApprovalCard,
  type ApprovalDescribeContext,
  ApprovalHandlerRegistry,
  type ApprovalInstanceSummary,
  type ApprovalRequestHandler,
} from '../../src/approvals/engine/contract';
import { ProblemException } from '../../src/common/problem/problem.exception';
import { DbContext } from '../../src/db/db-context';
import { approvalActions, approvalAssignees, notifications } from '../../src/db/schema';
import { asSystem, asUser } from './db';

export interface TestCall {
  readonly kind: 'approved' | 'rejected' | 'cancelled';
  readonly requestId: string;
  readonly context: ApprovalCallbackContext;
  readonly reason?: string;
}

/**
 * The engine tests' own request type (APR-01, "Tests"): `test_request`. It records its callbacks,
 * refuses an approval for the IDs in `refuse` (as a module would for a balance problem), and
 * describes every request as "Pengajuan uji".
 */
export class TestRequestHandler implements ApprovalRequestHandler {
  readonly type = 'test_request' as const;
  readonly calls: TestCall[] = [];
  readonly refuse = new Set<string>();
  readonly describeCalls: { context: ApprovalDescribeContext; ids: readonly string[] }[] = [];

  async onApproved(context: ApprovalCallbackContext, requestId: string): Promise<void> {
    if (this.refuse.has(requestId)) {
      throw new ProblemException({
        status: 409,
        code: 'TEST_REFUSED',
        detail: 'The test module refuses this approval.',
      });
    }
    this.calls.push({ kind: 'approved', requestId, context });
  }

  async onRejected(context: ApprovalCallbackContext, requestId: string, reason: string) {
    this.calls.push({ kind: 'rejected', requestId, context, reason });
  }

  async onCancelled(context: ApprovalCallbackContext, requestId: string): Promise<void> {
    this.calls.push({ kind: 'cancelled', requestId, context });
  }

  async describe(
    context: ApprovalDescribeContext,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalCard>> {
    this.describeCalls.push({ context, ids });
    return new Map(
      ids.map((id) => [
        id,
        {
          title: context.locale === 'en' ? 'Test request' : 'Pengajuan uji',
          subtitle: '1 hari',
          period: { from: '2026-12-10', to: '2026-12-12' },
          link: `tests/${id}`,
          facts: [{ label: 'Relasi', value: context.viewer.relation }],
          requestStatus: null,
        },
      ]),
    );
  }

  callsFor(requestId: string): TestCall[] {
    return this.calls.filter((call) => call.requestId === requestId);
  }
}

/** Registers a fresh test handler with the app or worker. */
export function registerTestHandler(app: INestApplicationContext): TestRequestHandler {
  const registry = app.get(ApprovalHandlerRegistry);
  const existing = registry.get('test_request');
  if (existing instanceof TestRequestHandler) {
    return existing;
  }
  const handler = new TestRequestHandler();
  registry.register(handler);
  return handler;
}

/** Submits a `test_request` for the employee, as their user, in the company's tenant context. */
export async function submitTest(
  app: INestApplicationContext,
  companyId: string,
  requester: { employeeId: string; userId: string },
  requestId: string = randomUUID(),
): Promise<ApprovalInstanceSummary> {
  return asUser(requester.userId, () =>
    app.get(DbContext).withTenant(companyId, () =>
      app.get(ApprovalEngineService).submit({
        requestType: 'test_request',
        requestId,
        requesterEmployeeId: requester.employeeId,
      }),
    ),
  );
}

/** Pending assignees of an instance's step, by user. */
export function pendingAssignees(app: INestApplicationContext, companyId: string, id: string) {
  return asSystem(() =>
    app.get(DbContext).withTenant(companyId, async (tx) =>
      (
        await tx
          .select()
          .from(approvalAssignees)
          .where(
            and(
              eq(approvalAssignees.companyId, companyId),
              eq(approvalAssignees.instanceId, id),
              eq(approvalAssignees.status, 'pending'),
            ),
          )
      )
        .map((row) => row.userId)
        .sort(),
    ),
  );
}

/** The history of an instance. */
export function actionsOf(app: INestApplicationContext, companyId: string, id: string) {
  return asSystem(() =>
    app.get(DbContext).withTenant(companyId, (tx) =>
      tx
        .select()
        .from(approvalActions)
        .where(and(eq(approvalActions.companyId, companyId), eq(approvalActions.instanceId, id)))
        .orderBy(asc(approvalActions.actedAt), asc(approvalActions.id)),
    ),
  );
}

/** A user's notifications of a type, read in their self context. */
export function notificationsOf(app: INestApplicationContext, userId: string, type: string) {
  return asUser(userId, () =>
    app.get(DbContext).withSelf((tx) =>
      tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.type, type))),
    ),
  );
}

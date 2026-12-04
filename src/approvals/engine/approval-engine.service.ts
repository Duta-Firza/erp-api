import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, lt, type SQL } from 'drizzle-orm';
import { currentRequestContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  type ApprovalAssigneeRow,
  type ApprovalCancelReason,
  type ApprovalInstanceRow,
  type ApprovalReasonCode,
  type ApprovalRequestType,
  type AssigneeSource,
  approvalActions,
  approvalAssignees,
  approvalFlows,
  approvalInstances,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { ApprovalNotifier } from './approval-notifications';
import { ApproverDirectory } from './approver-directory';
import {
  type ApprovalActor,
  type ApprovalCallbackContext,
  type ApprovalEngine,
  ApprovalHandlerRegistry,
  type ApprovalInstanceSummary,
} from './contract';
import { DEFAULT_FLOW, resolveStep, type StepOutcome } from './step-resolution';

/** How a step ended up, for the submit audit entry and the callers. */
interface StepEvent {
  readonly step: number;
  readonly outcome: StepOutcome;
}

/** Where an instance stands after the engine moved it. */
type Advance =
  | { readonly state: 'waiting'; readonly step: number; readonly events: StepEvent[] }
  | { readonly state: 'needs_assignment'; readonly step: number; readonly events: StepEvent[] }
  | { readonly state: 'approved'; readonly events: StepEvent[] };

/** Why the engine re-resolves a pending step (APR-01). */
export type ReResolveReason = Extract<
  ApprovalReasonCode,
  'manager_changed' | 'position_changed' | 'role_changed' | 'approver_left'
>;

/**
 * `409 APPROVAL_ALREADY_DECIDED`. The outcome is `approvalStatus`, because the problem's own
 * `status` member is the HTTP status (RFC 9457).
 */
export function alreadyDecided(extensions: {
  approvalStatus: string;
  decidedBy: { fullName: string } | null;
  decidedAt: string | null;
}): ProblemException {
  return new ProblemException({
    status: 409,
    code: 'APPROVAL_ALREADY_DECIDED',
    detail: 'This request is no longer waiting for this decision.',
    extensions,
  });
}

export function notApprover(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'APPROVAL_NOT_APPROVER',
    detail: 'You cannot decide this step.',
  });
}

/**
 * The approval engine (APR-01): submits, decides, cancels, reassigns and re-resolves instances in
 * the current tenant transaction. Every operation that may run a handler locks the instance row
 * first (`SELECT … FOR UPDATE`), so handlers always run after the instance lock and before their
 * own employee lock. Notifications are stored in the same transaction and delivered after commit.
 */
@Injectable()
export class ApprovalEngineService implements ApprovalEngine {
  constructor(
    private readonly db: DbContext,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly directory: ApproverDirectory,
    private readonly notifier: ApprovalNotifier,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
  ) {}

  async submit(input: {
    requestType: ApprovalRequestType;
    requestId: string;
    requesterEmployeeId: string;
  }): Promise<ApprovalInstanceSummary> {
    const companyId = this.tenant();
    const tx = this.db.requireTransaction();
    this.registry.require(input.requestType);
    const [pending] = await tx
      .select({ id: approvalInstances.id })
      .from(approvalInstances)
      .where(
        and(
          eq(approvalInstances.companyId, companyId),
          eq(approvalInstances.requestType, input.requestType),
          eq(approvalInstances.requestId, input.requestId),
          eq(approvalInstances.status, 'pending'),
        ),
      );
    if (pending !== undefined) {
      throw pendingExists();
    }
    const requesterUserId = await this.directory.userOfEmployee(
      companyId,
      input.requesterEmployeeId,
    );
    if (requesterUserId === undefined) {
      throw new Error('The requester is not an employee of this company');
    }
    const [flow] = await tx
      .select()
      .from(approvalFlows)
      .where(
        and(
          eq(approvalFlows.companyId, companyId),
          eq(approvalFlows.requestType, input.requestType),
        ),
      );
    const now = new Date();
    let row: ApprovalInstanceRow | undefined;
    try {
      [row] = await tx
        .insert(approvalInstances)
        .values({
          companyId,
          requestType: input.requestType,
          requestId: input.requestId,
          requesterEmployeeId: input.requesterEmployeeId,
          requesterUserId,
          flowId: flow?.id ?? null,
          steps: flow?.steps ?? DEFAULT_FLOW.steps,
          skipRepeatedApprover: flow?.skipRepeatedApprover ?? DEFAULT_FLOW.skipRepeatedApprover,
          status: 'pending',
          currentStep: 1,
          submittedAt: now,
          stepStartedAt: now,
        })
        .returning();
    } catch (error) {
      if (uniqueViolationConstraint(error) === 'approval_instances_pending_request_key') {
        throw pendingExists();
      }
      throw error;
    }
    if (row === undefined) {
      throw new Error('insert into approval_instances returned nothing');
    }
    // The instance lock comes before any handler runs (a submit that skips every step).
    const locked = await this.lock(row.id);
    await this.recordAction(locked, { step: null, action: 'submit', actor: this.actor() });
    const result = await this.advance(locked, 1, now, { type: 'system' });
    await this.audit.record({
      entityType: 'approval',
      entityId: locked.id,
      action: 'submit',
      metadata: {
        requestType: locked.requestType,
        requestId: locked.requestId,
        flowId: locked.flowId,
        steps: result.events.map((event) => describeEvent(event)),
      },
    });
    return this.summary(locked.id);
  }

  async cancel(input: {
    instanceId: string;
    actor: ApprovalActor;
    reason?: ApprovalCancelReason;
  }): Promise<ApprovalInstanceSummary> {
    const row = await this.lock(input.instanceId);
    if (row.status !== 'pending') {
      throw await this.decidedProblem(row);
    }
    const reason = input.reason ?? (input.actor.type === 'user' ? 'withdrawn' : 'expired');
    const now = new Date();
    const pending = await this.pendingAssignees(row);
    await this.closeAssignees(
      pending.map((assignee) => assignee.id),
      'superseded',
      now,
    );
    const [ended] = await this.db
      .requireTransaction()
      .update(approvalInstances)
      .set({
        status: 'cancelled',
        cancelReason: reason,
        currentStep: null,
        needsAssignment: false,
        decidedAt: now,
        updatedAt: now,
      })
      .where(this.byId(row.companyId, row.id))
      .returning();
    const instance = ended ?? row;
    await this.recordAction(instance, {
      step: null,
      action: 'cancel',
      actor: input.actor,
      reasonCode: reason,
    });
    await this.registry
      .require(row.requestType)
      .onCancelled(this.callbackContext(row, input.actor, now, reason), row.requestId);
    await this.notifier.cancelled(
      row,
      pending.map((assignee) => assignee.userId),
    );
    await this.audit.record({
      entityType: 'approval',
      entityId: row.id,
      action: 'cancel',
      ...(input.actor.type === 'system' ? { asSystem: true } : {}),
      metadata: { requestType: row.requestType, requestId: row.requestId, reason },
    });
    return this.summary(row.id);
  }

  /**
   * Approves or rejects the current step as one of its pending assignees. The first decision wins:
   * a step or instance that is no longer pending answers `409 APPROVAL_ALREADY_DECIDED`.
   */
  async decide(input: {
    instanceId: string;
    step: number;
    userId: string;
    decision: 'approve' | 'reject';
    text: string | null;
  }): Promise<ApprovalInstanceSummary> {
    const row = await this.lock(input.instanceId);
    if (row.status !== 'pending' || row.currentStep !== input.step) {
      throw await this.decidedProblem(row, input.step);
    }
    const pending = await this.pendingAssignees(row);
    const own = pending.find((assignee) => assignee.userId === input.userId);
    if (own === undefined) {
      throw notApprover();
    }
    const now = new Date();
    const actor: ApprovalActor = { type: 'user', userId: input.userId };
    await this.closeAssignees(
      [own.id],
      input.decision === 'approve' ? 'approved' : 'rejected',
      now,
    );
    await this.closeAssignees(
      pending.filter((assignee) => assignee.id !== own.id).map((assignee) => assignee.id),
      'superseded',
      now,
    );
    await this.recordAction(row, {
      step: input.step,
      action: input.decision,
      actor,
      reason: input.text,
    });
    if (input.decision === 'approve') {
      await this.advance(row, input.step + 1, now, actor);
    } else {
      const [ended] = await this.db
        .requireTransaction()
        .update(approvalInstances)
        .set({ status: 'rejected', currentStep: null, decidedAt: now, updatedAt: now })
        .where(this.byId(row.companyId, row.id))
        .returning();
      await this.registry
        .require(row.requestType)
        .onRejected(this.callbackContext(row, actor, now), row.requestId, input.text ?? '');
      await this.notifier.decided(ended ?? row, 'rejected');
    }
    await this.audit.record({
      entityType: 'approval',
      entityId: row.id,
      action: input.decision,
      metadata: {
        requestType: row.requestType,
        requestId: row.requestId,
        step: input.step,
        ...(input.text === null
          ? {}
          : { [input.decision === 'approve' ? 'note' : 'reason']: input.text }),
      },
    });
    return this.summary(row.id);
  }

  /**
   * Replaces the current step's assignees with 1 to 5 members (not the requester), by an admin with
   * `approvals.request.manage`. Automatic re-resolution then leaves the step alone.
   */
  async reassign(input: {
    instanceId: string;
    step: number;
    userIds: readonly string[];
    reason: string;
  }): Promise<ApprovalInstanceSummary> {
    const row = await this.lock(input.instanceId);
    if (row.status !== 'pending' || row.currentStep !== input.step) {
      throw await this.decidedProblem(row, input.step);
    }
    const targets = [...new Set(input.userIds)];
    const members = await this.directory.activeMembers(row.companyId, targets);
    const invalid = targets.findIndex(
      (userId) => userId === row.requesterUserId || !members.has(userId),
    );
    if (invalid >= 0) {
      throw new ProblemException({
        status: 422,
        code: 'REASSIGN_TARGET_INVALID',
        detail: 'Choose active members of the company other than the requester.',
        errors: [
          {
            path: `userIds.${invalid}`,
            code: 'REASSIGN_TARGET_INVALID',
            message: 'Not an allowed approver',
          },
        ],
      });
    }
    const now = new Date();
    const pending = await this.pendingAssignees(row);
    const before = pending.map((assignee) => assignee.userId);
    await this.closeAssignees(
      pending.map((assignee) => assignee.id),
      'removed',
      now,
    );
    await this.insertAssignees(row, input.step, targets, 'reassigned', now);
    await this.db
      .requireTransaction()
      .update(approvalInstances)
      .set({ needsAssignment: false, updatedAt: now })
      .where(this.byId(row.companyId, row.id));
    await this.recordAction(row, {
      step: input.step,
      action: 'reassign',
      actor: this.actor(),
      reason: input.reason,
      metadata: { from: before, to: targets },
    });
    await this.notifier.requested(
      { ...row, needsAssignment: false },
      targets.filter((userId) => !before.includes(userId)),
    );
    await this.audit.record({
      entityType: 'approval',
      entityId: row.id,
      action: 'reassign',
      metadata: {
        requestType: row.requestType,
        requestId: row.requestId,
        step: input.step,
        reason: input.reason,
        from: before,
        to: targets,
      },
    });
    return this.summary(row.id);
  }

  async summaries(
    instanceIds: readonly string[],
  ): Promise<ReadonlyMap<string, ApprovalInstanceSummary>> {
    if (instanceIds.length === 0) {
      return new Map();
    }
    const companyId = this.tenant();
    const tx = this.db.requireTransaction();
    const rows = await tx
      .select()
      .from(approvalInstances)
      .where(
        and(
          eq(approvalInstances.companyId, companyId),
          inArray(approvalInstances.id, [...new Set(instanceIds)]),
        ),
      );
    const pending =
      rows.length === 0
        ? []
        : await tx
            .select()
            .from(approvalAssignees)
            .where(
              and(
                eq(approvalAssignees.companyId, companyId),
                inArray(
                  approvalAssignees.instanceId,
                  rows.map((row) => row.id),
                ),
                eq(approvalAssignees.status, 'pending'),
              ),
            )
            .orderBy(asc(approvalAssignees.assignedAt), asc(approvalAssignees.id));
    const people = await this.directory.people(pending.map((assignee) => assignee.userId));
    return new Map(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          requestType: row.requestType,
          requestId: row.requestId,
          status: row.status,
          currentStep: row.currentStep,
          totalSteps: row.steps.length,
          pendingApprovers: pending
            .filter(
              (assignee) => assignee.instanceId === row.id && assignee.step === row.currentStep,
            )
            .map((assignee) => ({
              userId: assignee.userId,
              fullName: people.get(assignee.userId)?.fullName ?? '—',
            })),
          needsAssignment: row.needsAssignment,
        },
      ]),
    );
  }

  async isParticipant(instanceId: string, userId: string): Promise<boolean> {
    return (await this.participantIn([instanceId], userId)).has(instanceId);
  }

  async participantIn(
    instanceIds: readonly string[],
    userId: string,
  ): Promise<ReadonlySet<string>> {
    if (instanceIds.length === 0) {
      return new Set();
    }
    const companyId = this.tenant();
    const rows = await this.db
      .requireTransaction()
      .selectDistinct({ instanceId: approvalAssignees.instanceId })
      .from(approvalAssignees)
      .where(
        and(
          eq(approvalAssignees.companyId, companyId),
          inArray(approvalAssignees.instanceId, [...new Set(instanceIds)]),
          eq(approvalAssignees.userId, userId),
        ),
      );
    return new Set(rows.map((row) => row.instanceId));
  }

  /** One instance's summary. */
  async summary(instanceId: string): Promise<ApprovalInstanceSummary> {
    const summary = (await this.summaries([instanceId])).get(instanceId);
    if (summary === undefined) {
      throw notFoundProblem('No such approval.');
    }
    return summary;
  }

  /**
   * Re-resolves the current step of every pending instance of the company (APR-01): new approvers
   * are added and notified, approvers who no longer apply are removed, and one `reassign` action is
   * recorded by the system. Steps reassigned by hand only lose assignees who left the company.
   * Returns how many instances changed.
   */
  async reResolveCompany(companyId: string, reason: ReResolveReason): Promise<number> {
    const ids = await this.pendingIds(companyId);
    let changed = 0;
    for (const id of ids) {
      changed += (await this.reResolve(id, reason)) ? 1 : 0;
    }
    return changed;
  }

  /** The nightly safety check: steps with an assignee who left, and instances without one. */
  async verifyCompany(companyId: string): Promise<number> {
    const ids = await this.pendingIds(companyId);
    let changed = 0;
    for (const id of ids) {
      const row = await this.lock(id);
      if (row.status !== 'pending') {
        continue;
      }
      if (row.needsAssignment) {
        changed += (await this.reResolve(id, 'role_changed')) ? 1 : 0;
        continue;
      }
      const pending = await this.pendingAssignees(row);
      const members = await this.directory.activeMembers(
        companyId,
        pending.map((assignee) => assignee.userId),
      );
      if (pending.some((assignee) => !members.has(assignee.userId))) {
        changed += (await this.reResolve(id, 'approver_left')) ? 1 : 0;
      }
    }
    return changed;
  }

  /** Cancels the pending instances of a requester whose employment ended (`requester_left`). */
  async cancelForRequester(companyId: string, employeeId: string): Promise<number> {
    const rows = await this.db
      .requireTransaction()
      .select({ id: approvalInstances.id })
      .from(approvalInstances)
      .where(
        and(
          eq(approvalInstances.companyId, companyId),
          eq(approvalInstances.requesterEmployeeId, employeeId),
          eq(approvalInstances.status, 'pending'),
        ),
      )
      .orderBy(asc(approvalInstances.id));
    for (const row of rows) {
      await this.cancel({
        instanceId: row.id,
        actor: { type: 'system' },
        reason: 'requester_left',
      });
    }
    return rows.length;
  }

  /** Whether the user has pending assignee rows in the current company. */
  async hasPendingAssignments(companyId: string, userId: string): Promise<boolean> {
    const [row] = await this.db
      .requireTransaction()
      .select({ id: approvalAssignees.id })
      .from(approvalAssignees)
      .where(
        and(
          eq(approvalAssignees.companyId, companyId),
          eq(approvalAssignees.userId, userId),
          eq(approvalAssignees.status, 'pending'),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /**
   * The daily reminder digest (APR-01): one `approval.reminder` per assignee with steps waiting
   * over 24 hours, with the count. Returns how many people were reminded.
   */
  async remindCompany(companyId: string, date: string, now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - 24 * 3600_000);
    const rows = await this.db
      .requireTransaction()
      .select({ userId: approvalAssignees.userId, instanceId: approvalAssignees.instanceId })
      .from(approvalAssignees)
      .innerJoin(
        approvalInstances,
        and(
          eq(approvalInstances.companyId, approvalAssignees.companyId),
          eq(approvalInstances.id, approvalAssignees.instanceId),
        ),
      )
      .where(
        and(
          eq(approvalAssignees.companyId, companyId),
          eq(approvalAssignees.status, 'pending'),
          eq(approvalInstances.status, 'pending'),
          lt(approvalInstances.stepStartedAt, cutoff),
        ),
      );
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.userId, (counts.get(row.userId) ?? 0) + 1);
    }
    for (const [userId, count] of counts) {
      await this.notifier.reminder(companyId, userId, count, date);
    }
    return counts.size;
  }

  // ---------------------------------------------------------------------------------------------

  private async reResolve(instanceId: string, reason: ReResolveReason): Promise<boolean> {
    const row = await this.lock(instanceId);
    if (row.status !== 'pending' || row.currentStep === null) {
      return false;
    }
    const step = row.currentStep;
    const now = new Date();
    let pending = await this.pendingAssignees(row);
    if (pending.some((assignee) => assignee.source === 'reassigned')) {
      const members = await this.directory.activeMembers(
        row.companyId,
        pending.map((assignee) => assignee.userId),
      );
      const gone = pending.filter((assignee) => !members.has(assignee.userId));
      if (gone.length === 0) {
        return false;
      }
      await this.closeAssignees(
        gone.map((assignee) => assignee.id),
        'removed',
        now,
      );
      const remaining = pending.filter((assignee) => members.has(assignee.userId));
      if (remaining.length > 0) {
        await this.recordSystemReassign(row, step, reason, {
          from: pending.map((assignee) => assignee.userId),
          to: remaining.map((assignee) => assignee.userId),
        });
        return true;
      }
      pending = [];
    }
    const outcome = await this.resolve(row, step);
    const before = pending.map((assignee) => assignee.userId).sort();
    if (outcome.outcome === 'approvers') {
      const after = [...outcome.approvers].sort();
      const sameSource = pending.every((assignee) => assignee.source === outcome.source);
      if (!row.needsAssignment && sameSource && before.join() === after.join()) {
        return false;
      }
      const leaving = pending.filter(
        (assignee) => !after.includes(assignee.userId) || assignee.source !== outcome.source,
      );
      await this.closeAssignees(
        leaving.map((assignee) => assignee.id),
        'removed',
        now,
      );
      const staying = new Set(
        pending
          .filter((assignee) => !leaving.includes(assignee))
          .map((assignee) => assignee.userId),
      );
      const added = after.filter((userId) => !staying.has(userId));
      await this.insertAssignees(row, step, added, outcome.source, now);
      await this.db
        .requireTransaction()
        .update(approvalInstances)
        .set({ needsAssignment: false, updatedAt: now })
        .where(this.byId(row.companyId, row.id));
      await this.recordSystemReassign(row, step, reason, { from: before, to: after });
      await this.notifier.requested(
        { ...row, needsAssignment: false },
        added.filter((userId) => !before.includes(userId)),
      );
      return true;
    }
    await this.closeAssignees(
      pending.map((assignee) => assignee.id),
      'removed',
      now,
    );
    if (outcome.outcome === 'needs_assignment') {
      if (row.needsAssignment && pending.length === 0) {
        return false;
      }
      await this.db
        .requireTransaction()
        .update(approvalInstances)
        .set({ needsAssignment: true, updatedAt: now })
        .where(this.byId(row.companyId, row.id));
      await this.recordSystemReassign(row, step, reason, { from: before, to: [] });
      if (!row.needsAssignment) {
        await this.notifier.unassigned(row, await this.companyCode(row.companyId));
      }
      return true;
    }
    // The step is now skipped (for example the requester became their own approver).
    await this.recordAction(row, {
      step,
      action: 'skip',
      actor: { type: 'system' },
      reasonCode: outcome.reason,
    });
    await this.advance(row, step + 1, now, { type: 'system' });
    await this.audit.record({
      entityType: 'approval',
      entityId: row.id,
      action: 'reassign',
      asSystem: true,
      metadata: {
        requestType: row.requestType,
        requestId: row.requestId,
        step,
        reason,
        skipped: outcome.reason,
      },
    });
    return true;
  }

  private async recordSystemReassign(
    row: ApprovalInstanceRow,
    step: number,
    reason: ReResolveReason,
    change: { from: string[]; to: string[] },
  ): Promise<void> {
    await this.recordAction(row, {
      step,
      action: 'reassign',
      actor: { type: 'system' },
      reasonCode: reason,
      metadata: change,
    });
    await this.audit.record({
      entityType: 'approval',
      entityId: row.id,
      action: 'reassign',
      asSystem: true,
      metadata: { requestType: row.requestType, requestId: row.requestId, step, reason, ...change },
    });
  }

  /**
   * Resolves steps from `fromStep` on: skipped steps are recorded and passed, the first step with
   * approvers (or none at all) becomes current, and past the last step the instance is approved and
   * the handler's `onApproved` runs.
   */
  private async advance(
    row: ApprovalInstanceRow,
    fromStep: number,
    now: Date,
    finalActor: ApprovalActor,
  ): Promise<Advance> {
    const tx = this.db.requireTransaction();
    const events: StepEvent[] = [];
    for (let step = fromStep; step <= row.steps.length; step++) {
      const outcome = await this.resolve(row, step);
      events.push({ step, outcome });
      if (outcome.outcome === 'skip') {
        await this.recordAction(row, {
          step,
          action: 'skip',
          actor: { type: 'system' },
          reasonCode: outcome.reason,
        });
        continue;
      }
      const needsAssignment = outcome.outcome === 'needs_assignment';
      const [moved] = await tx
        .update(approvalInstances)
        .set({ currentStep: step, stepStartedAt: now, needsAssignment, updatedAt: now })
        .where(this.byId(row.companyId, row.id))
        .returning();
      const instance = moved ?? row;
      if (outcome.outcome === 'approvers') {
        await this.insertAssignees(instance, step, outcome.approvers, outcome.source, now);
        await this.notifier.requested(instance, outcome.approvers);
        return { state: 'waiting', step, events };
      }
      await this.notifier.unassigned(instance, await this.companyCode(row.companyId));
      return { state: 'needs_assignment', step, events };
    }
    const [approved] = await tx
      .update(approvalInstances)
      .set({
        status: 'approved',
        currentStep: null,
        needsAssignment: false,
        decidedAt: now,
        updatedAt: now,
      })
      .where(this.byId(row.companyId, row.id))
      .returning();
    await this.registry
      .require(row.requestType)
      .onApproved(this.callbackContext(row, finalActor, now), row.requestId);
    await this.notifier.decided(approved ?? row, 'approved');
    return { state: 'approved', events };
  }

  private async resolve(row: ApprovalInstanceRow, step: number): Promise<StepOutcome> {
    const resolver = row.steps[step - 1]?.resolver;
    if (resolver === undefined) {
      throw new Error(`Instance ${row.id} has no step ${step}`);
    }
    const candidates = await this.directory.candidates(
      row.companyId,
      resolver,
      row.requesterEmployeeId,
    );
    const approvedEarlier = row.skipRepeatedApprover
      ? new Set(
          (
            await this.db
              .requireTransaction()
              .select({ userId: approvalAssignees.userId })
              .from(approvalAssignees)
              .where(
                and(
                  eq(approvalAssignees.companyId, row.companyId),
                  eq(approvalAssignees.instanceId, row.id),
                  eq(approvalAssignees.status, 'approved'),
                  lt(approvalAssignees.step, step),
                ),
              )
          ).map((assignee) => assignee.userId),
        )
      : new Set<string>();
    return resolveStep(candidates, row.requesterUserId, {
      skipRepeatedApprover: row.skipRepeatedApprover,
      approvedEarlier,
    });
  }

  private async insertAssignees(
    row: ApprovalInstanceRow,
    step: number,
    userIds: readonly string[],
    source: AssigneeSource,
    now: Date,
  ): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    const employeeIds = await this.directory.employeeIdsOf(row.companyId, userIds);
    await this.db
      .requireTransaction()
      .insert(approvalAssignees)
      .values(
        userIds.map((userId) => ({
          companyId: row.companyId,
          instanceId: row.id,
          step,
          userId,
          employeeId: employeeIds.get(userId) ?? null,
          source,
          status: 'pending' as const,
          assignedAt: now,
        })),
      );
  }

  private async closeAssignees(
    ids: readonly string[],
    status: 'approved' | 'rejected' | 'superseded' | 'removed',
    now: Date,
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await this.db
      .requireTransaction()
      .update(approvalAssignees)
      .set({ status, closedAt: now })
      .where(inArray(approvalAssignees.id, [...ids]));
  }

  private async pendingAssignees(row: ApprovalInstanceRow): Promise<ApprovalAssigneeRow[]> {
    if (row.currentStep === null) {
      return [];
    }
    return this.db
      .requireTransaction()
      .select()
      .from(approvalAssignees)
      .where(
        and(
          eq(approvalAssignees.companyId, row.companyId),
          eq(approvalAssignees.instanceId, row.id),
          eq(approvalAssignees.step, row.currentStep),
          eq(approvalAssignees.status, 'pending'),
        ),
      )
      .orderBy(asc(approvalAssignees.assignedAt), asc(approvalAssignees.id));
  }

  private async recordAction(
    row: ApprovalInstanceRow,
    action: {
      step: number | null;
      action: 'submit' | 'approve' | 'reject' | 'skip' | 'reassign' | 'cancel';
      actor: ApprovalActor;
      reason?: string | null;
      reasonCode?: ApprovalReasonCode;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.db
      .requireTransaction()
      .insert(approvalActions)
      .values({
        companyId: row.companyId,
        instanceId: row.id,
        step: action.step,
        action: action.action,
        actorType: action.actor.type,
        actorUserId: action.actor.type === 'user' ? action.actor.userId : null,
        reason: action.reason ?? null,
        reasonCode: action.reasonCode ?? null,
        metadata: action.metadata ?? null,
      });
  }

  /** Locks the instance row of the current company, or answers `404`. */
  async lock(instanceId: string): Promise<ApprovalInstanceRow> {
    const companyId = this.tenant();
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(approvalInstances)
      .where(this.byId(companyId, instanceId))
      .for('update');
    if (row === undefined) {
      throw notFoundProblem('No such approval.');
    }
    return row;
  }

  /** `409 APPROVAL_ALREADY_DECIDED` with who decided and when. */
  private async decidedProblem(row: ApprovalInstanceRow, step?: number): Promise<ProblemException> {
    const tx = this.db.requireTransaction();
    const conditions: SQL[] = [
      eq(approvalActions.companyId, row.companyId),
      eq(approvalActions.instanceId, row.id),
      inArray(approvalActions.action, ['approve', 'reject', 'cancel']),
    ];
    if (row.status === 'pending' && step !== undefined) {
      conditions.push(eq(approvalActions.step, step));
    }
    const [action] = await tx
      .select()
      .from(approvalActions)
      .where(and(...conditions))
      .orderBy(desc(approvalActions.actedAt), desc(approvalActions.id))
      .limit(1);
    const people =
      action?.actorUserId === null || action?.actorUserId === undefined
        ? new Map()
        : await this.directory.people([action.actorUserId]);
    const name =
      action?.actorUserId === null || action?.actorUserId === undefined
        ? undefined
        : people.get(action.actorUserId)?.fullName;
    const status =
      row.status === 'pending'
        ? action?.action === 'reject'
          ? 'rejected'
          : 'approved'
        : row.status;
    return alreadyDecided({
      approvalStatus: status,
      decidedBy: name === undefined ? null : { fullName: name },
      decidedAt: (action?.actedAt ?? row.decidedAt)?.toISOString() ?? null,
    });
  }

  private async pendingIds(companyId: string): Promise<string[]> {
    const rows = await this.db
      .requireTransaction()
      .select({ id: approvalInstances.id })
      .from(approvalInstances)
      .where(
        and(eq(approvalInstances.companyId, companyId), eq(approvalInstances.status, 'pending')),
      )
      .orderBy(asc(approvalInstances.id));
    return rows.map((row) => row.id);
  }

  private callbackContext(
    row: ApprovalInstanceRow,
    actor: ApprovalActor,
    occurredAt: Date,
    cancelReason?: ApprovalCancelReason,
  ): ApprovalCallbackContext {
    return {
      companyId: row.companyId,
      instanceId: row.id,
      actor,
      occurredAt,
      ...(cancelReason === undefined ? {} : { cancelReason }),
    };
  }

  private async companyCode(companyId: string): Promise<string> {
    return (await this.companies.find(companyId))?.code ?? '';
  }

  private byId(companyId: string, id: string): SQL | undefined {
    return and(eq(approvalInstances.companyId, companyId), eq(approvalInstances.id, id));
  }

  private actor(): ApprovalActor {
    const actor = currentRequestContext()?.actor;
    return actor?.type === 'user' ? { type: 'user', userId: actor.userId } : { type: 'system' };
  }

  private tenant(): string {
    const current = this.db.current;
    if (current?.kind !== 'tenant' || current.companyId === null) {
      throw new Error('The approval engine runs inside a tenant transaction');
    }
    return current.companyId;
  }
}

function pendingExists(): ProblemException {
  return new ProblemException({
    status: 409,
    code: 'APPROVAL_PENDING_EXISTS',
    detail: 'This request already has a pending approval.',
  });
}

function describeEvent(event: StepEvent): Record<string, unknown> {
  switch (event.outcome.outcome) {
    case 'approvers':
      return { step: event.step, approvers: event.outcome.approvers, source: event.outcome.source };
    case 'skip':
      return { step: event.step, skipped: event.outcome.reason };
    case 'needs_assignment':
      return { step: event.step, needsAssignment: true };
  }
}

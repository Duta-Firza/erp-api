import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, ne } from 'drizzle-orm';
import { ApprovalEngineService } from '../../approvals/engine/approval-engine.service';
import { requestHash } from '../../attendance/clock/clock-rules';
import { AttendanceJobs } from '../../attendance/jobs/attendance-jobs';
import { addDays } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type EmployeeRow,
  type LeaveCancellationRow,
  type LeaveRequestRow,
  leaveCancellations,
  leaveRequestDays,
  leaveRequests,
} from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { FilesService } from '../../platform/storage/files.service';
import { LeaveLedgerViews } from '../ledger/leave-ledger-views';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { LeaveTypesService, toPolicy } from '../types/leave-types.service';
import {
  type EvaluatedType,
  type Evaluation,
  LeaveRequestEvaluator,
  type LeaveRequestInput,
  type RuleProblem,
} from './leave-request-evaluator';

export interface SubmitInput extends LeaveRequestInput {
  readonly reason: string;
}

const RULE_DETAILS: Readonly<Record<string, string>> = {
  NOT_AN_EMPLOYEE: 'You have no employment in this company.',
  LEAVE_TYPE_UNAVAILABLE: 'This leave type is not available to you.',
  LEAVE_NOT_ELIGIBLE: 'You are not eligible for this leave type yet.',
  LEAVE_RANGE_INVALID: 'The end date is before the start date.',
  LEAVE_RANGE_TOO_LONG: 'The range is too long or starts too far ahead.',
  LEAVE_OUTSIDE_EMPLOYMENT: 'Some dates are outside your employment.',
  LEAVE_BEFORE_START_DATE: 'Some dates are before the company started using leave.',
  LEAVE_HALF_DAY_NOT_ALLOWED: 'A half day is not allowed here.',
  LEAVE_NO_WORKING_DAYS: 'The range has no day that counts.',
  LEAVE_NOTICE_TOO_SHORT: 'This leave type needs more notice.',
  LEAVE_BACKDATE_TOO_FAR: 'The start is too far in the past.',
  LEAVE_MAX_DAYS_EXCEEDED: 'The request counts more days than allowed.',
  LEAVE_PERIOD_LIMIT_EXCEEDED: 'The request exceeds the limit of this leave type.',
  LEAVE_ATTACHMENT_REQUIRED: 'An attachment is required.',
  LEAVE_ATTACHMENT_NOT_ALLOWED: 'This leave type takes no attachment.',
  LEAVE_BALANCE_INSUFFICIENT: 'The balance does not cover the request.',
  LEAVE_OVERLAP: 'The request overlaps another leave request.',
};

/** The problem of a failed rule. */
export function ruleException(problem: RuleProblem): ProblemException {
  return new ProblemException({
    status: problem.status,
    code: problem.code,
    detail: RULE_DETAILS[problem.code] ?? 'The request breaks a leave rule.',
    extensions: problem.members,
  });
}

function notPending(): ProblemException {
  return conflictProblem('LEAVE_REQUEST_NOT_PENDING', 'This leave request is no longer pending.');
}

/**
 * Leave requests (LEV-04, LEV-05): the preview, the submission through the approval engine, the
 * attachment, withdrawal and cancellation requests. Runs in the request's tenant transaction;
 * submissions lock the employee row first, then create the approval instance.
 */
@Injectable()
export class LeaveRequestsService {
  constructor(
    private readonly db: DbContext,
    private readonly evaluator: LeaveRequestEvaluator,
    private readonly types: LeaveTypesService,
    private readonly settings: LeaveSettingsService,
    private readonly employees: EmployeeReader,
    private readonly views: LeaveLedgerViews,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly jobs: AttendanceJobs,
    @Inject(ApprovalEngineService) private readonly engine: ApprovalEngineService,
  ) {}

  async evaluatedType(companyId: string, leaveTypeId: string): Promise<EvaluatedType> {
    const { type, policy } = await this.types.row(companyId, leaveTypeId).catch(() => {
      throw fieldProblem(
        'LEAVE_TYPE_UNAVAILABLE',
        'leaveTypeId',
        'This leave type is not available.',
      );
    });
    return {
      id: type.id,
      name: type.name,
      archived: type.archivedAt !== null,
      policy: toPolicy(policy),
    };
  }

  /**
   * The LEV-04 preview of the signed-in employee, or of `employee` with `hr` (LEV-08: the rules of
   * HR-recorded leave, as `submit` with an `hrNote` applies them). Reads only.
   */
  async preview(
    companyId: string,
    input: LeaveRequestInput,
    options: { employee?: EmployeeRow; hr?: boolean } = {},
  ): Promise<Evaluation> {
    const employee = options.employee ?? (await this.views.ownEmployee(companyId));
    const type = await this.evaluatedType(companyId, input.leaveTypeId);
    return this.evaluator.evaluate(
      companyId,
      employee,
      type,
      await this.settings.of(companyId),
      input,
      { hr: options.hr === true },
    );
  }

  /**
   * Submits under the employee lock: every rule again, the pending request with its active days,
   * then `ApprovalEngine.submit`. A replay answers the original (`replayed`).
   */
  async submit(
    companyId: string,
    idempotencyKey: string,
    input: SubmitInput,
    options: { employee?: EmployeeRow; hrNote?: string } = {},
  ): Promise<{ request: LeaveRequestRow; replayed: boolean }> {
    const own = options.employee ?? (await this.views.ownEmployee(companyId));
    const hr = options.hrNote !== undefined;
    const [employee] = await this.employees.lockForUpdate(companyId, [own.id]);
    if (employee === undefined || employee.status !== 'active') {
      throw new ProblemException({
        status: 403,
        code: 'NOT_AN_EMPLOYEE',
        detail: RULE_DETAILS.NOT_AN_EMPLOYEE ?? '',
      });
    }
    const hash = requestHash({ ...input, hrNote: options.hrNote ?? null });
    const tx = this.db.requireTransaction();
    const [previous] = await tx
      .select()
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.companyId, companyId),
          eq(leaveRequests.employeeId, employee.id),
          eq(leaveRequests.idempotencyKey, idempotencyKey),
        ),
      );
    if (previous !== undefined) {
      if (!previous.requestHash.equals(hash)) {
        throw conflictProblem(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for another request.',
        );
      }
      return { request: previous, replayed: true };
    }
    const type = await this.evaluatedType(companyId, input.leaveTypeId);
    const evaluation = await this.evaluator.evaluate(
      companyId,
      employee,
      type,
      await this.settings.of(companyId),
      input,
      { hr },
    );
    const first = evaluation.errors[0];
    if (first !== undefined) {
      throw ruleException(first);
    }
    if (input.attachmentFileId !== undefined && input.attachmentFileId !== null) {
      await this.requireAttachment(companyId, input.attachmentFileId, employee.userId, hr);
    }
    if (input.handoverEmployeeId !== undefined && input.handoverEmployeeId !== null) {
      await this.requireHandover(companyId, input.handoverEmployeeId, employee.id);
    }
    const actor = currentUserId();
    const [request] = await tx
      .insert(leaveRequests)
      .values({
        companyId,
        employeeId: employee.id,
        leaveTypeId: type.id,
        startDate: input.startDate,
        endDate: input.endDate,
        halfDayPart: input.halfDayPart,
        daysCount: evaluation.daysCount,
        reason: input.reason,
        attachmentFileId: input.attachmentFileId ?? null,
        handoverEmployeeId: input.handoverEmployeeId ?? null,
        status: hr ? 'approved' : 'pending',
        origin: hr ? 'hr' : 'self',
        decidedAt: hr ? new Date() : null,
        decisionNote: options.hrNote ?? null,
        idempotencyKey,
        requestHash: hash,
        createdBy: actor,
        updatedBy: actor,
      })
      .returning();
    if (request === undefined) {
      throw new Error('insert into leave_requests returned nothing');
    }
    await this.insertDays(companyId, request, evaluation);
    if (hr) {
      // LEV-08: `LeaveHrService` writes the usage, then audits `leave_request · record` with it.
      return { request, replayed: false };
    }
    await this.audit.record({
      entityType: 'leave_request',
      entityId: request.id,
      action: 'create',
      changes: createdValues({
        leaveTypeId: type.id,
        startDate: input.startDate,
        endDate: input.endDate,
        halfDayPart: input.halfDayPart,
        daysCount: evaluation.daysCount,
        origin: request.origin,
      }),
    });
    const summary = await this.engine.submit({
      requestType: 'leave_request',
      requestId: request.id,
      requesterEmployeeId: employee.id,
    });
    await tx
      .update(leaveRequests)
      .set({ approvalInstanceId: summary.id })
      .where(and(eq(leaveRequests.companyId, companyId), eq(leaveRequests.id, request.id)));
    return { request: await this.requireRow(companyId, request.id), replayed: false };
  }

  /** Inserts the counted days as active days; the exclusion constraint is the last guard. */
  async insertDays(
    companyId: string,
    request: LeaveRequestRow,
    evaluation: Evaluation,
  ): Promise<void> {
    const days = evaluation.days.filter((day) => day.counted && day.portion !== null);
    if (days.length === 0) {
      return;
    }
    try {
      await this.db
        .requireTransaction()
        .insert(leaveRequestDays)
        .values(
          days.map((day) => ({
            companyId,
            leaveRequestId: request.id,
            employeeId: request.employeeId,
            date: day.date,
            portion: day.portion ?? 'full',
            amount: day.amount,
            periodStart: day.periodStart,
          })),
        );
    } catch (error) {
      if (isExclusionViolation(error)) {
        throw conflictProblem('LEAVE_OVERLAP', RULE_DETAILS.LEAVE_OVERLAP ?? '', { conflicts: [] });
      }
      throw error;
    }
  }

  /** Withdraws a pending request (the requester): the engine cancels, the handler marks it. */
  async withdraw(companyId: string, id: string): Promise<LeaveRequestRow> {
    const request = await this.requireOwn(companyId, id);
    if (request.status !== 'pending' || request.approvalInstanceId === null) {
      throw notPending();
    }
    const userId = currentUserId() ?? '';
    await this.engine.cancel({
      instanceId: request.approvalInstanceId,
      actor: { type: 'user', userId },
    });
    return this.requireRow(companyId, id);
  }

  /** Asks to cancel an approved leave (LEV-05). */
  async requestCancellation(
    companyId: string,
    id: string,
    idempotencyKey: string,
    reason: string,
  ): Promise<{ cancellation: LeaveCancellationRow; replayed: boolean }> {
    const request = await this.requireOwn(companyId, id);
    const tx = this.db.requireTransaction();
    const [previous] = await tx
      .select()
      .from(leaveCancellations)
      .where(
        and(
          eq(leaveCancellations.companyId, companyId),
          eq(leaveCancellations.employeeId, request.employeeId),
          eq(leaveCancellations.idempotencyKey, idempotencyKey),
        ),
      );
    if (previous !== undefined) {
      if (previous.leaveRequestId !== id || previous.reason !== reason) {
        throw conflictProblem(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for another request.',
        );
      }
      return { cancellation: previous, replayed: true };
    }
    if (request.status !== 'approved') {
      throw conflictProblem(
        'LEAVE_REQUEST_NOT_APPROVED',
        'Only an approved leave can be cancelled.',
      );
    }
    const pending = await this.pendingCancellation(companyId, id);
    if (pending !== undefined) {
      throw conflictProblem(
        'LEAVE_CANCELLATION_PENDING',
        'A cancellation of this leave is already waiting.',
      );
    }
    const settings = await this.settings.of(companyId);
    const lastDate = addDays(request.endDate, settings.cancellationWindowDays);
    if ((await this.evaluator.today(companyId)) > lastDate) {
      throw new ProblemException({
        status: 422,
        code: 'LEAVE_CANCELLATION_TOO_LATE',
        detail: 'This leave can no longer be cancelled.',
        extensions: { lastDate },
      });
    }
    const actor = currentUserId();
    const [cancellation] = await tx
      .insert(leaveCancellations)
      .values({
        companyId,
        leaveRequestId: id,
        employeeId: request.employeeId,
        reason,
        idempotencyKey,
        createdBy: actor,
        updatedBy: actor,
      })
      .returning();
    if (cancellation === undefined) {
      throw new Error('insert into leave_cancellations returned nothing');
    }
    await this.audit.record({
      entityType: 'leave_cancellation',
      entityId: cancellation.id,
      action: 'create',
      changes: createdValues({ leaveRequestId: id, reason }),
    });
    const summary = await this.engine.submit({
      requestType: 'leave_cancellation',
      requestId: cancellation.id,
      requesterEmployeeId: request.employeeId,
    });
    await tx
      .update(leaveCancellations)
      .set({ approvalInstanceId: summary.id })
      .where(
        and(
          eq(leaveCancellations.companyId, companyId),
          eq(leaveCancellations.id, cancellation.id),
        ),
      );
    return {
      cancellation: await this.requireCancellation(companyId, cancellation.id),
      replayed: false,
    };
  }

  async withdrawCancellation(companyId: string, id: string): Promise<LeaveCancellationRow> {
    const cancellation = await this.requireCancellation(companyId, id);
    await this.requireOwn(companyId, cancellation.leaveRequestId);
    if (cancellation.status !== 'pending' || cancellation.approvalInstanceId === null) {
      throw conflictProblem(
        'LEAVE_CANCELLATION_NOT_PENDING',
        'This cancellation is no longer pending.',
      );
    }
    await this.engine.cancel({
      instanceId: cancellation.approvalInstanceId,
      actor: { type: 'user', userId: currentUserId() ?? '' },
    });
    return this.requireCancellation(companyId, id);
  }

  /** Replaces or removes the attachment of a pending request (the requester). */
  async replaceAttachment(
    companyId: string,
    id: string,
    fileId: string | null,
  ): Promise<LeaveRequestRow> {
    const request = await this.requireOwn(companyId, id);
    if (request.status !== 'pending') {
      throw notPending();
    }
    const type = await this.evaluatedType(companyId, request.leaveTypeId);
    const policy = type.policy;
    const required =
      policy.attachmentMode === 'required' ||
      (policy.attachmentRequiredFromDays !== null &&
        request.daysCount >= policy.attachmentRequiredFromDays);
    if (fileId === null && required) {
      throw ruleException({ code: 'LEAVE_ATTACHMENT_REQUIRED', status: 422, members: {} });
    }
    if (fileId !== null) {
      if (policy.attachmentMode === 'none') {
        throw ruleException({ code: 'LEAVE_ATTACHMENT_NOT_ALLOWED', status: 422, members: {} });
      }
      await this.requireAttachment(companyId, fileId, currentUserId() ?? '', false, id);
    }
    await this.db
      .requireTransaction()
      .update(leaveRequests)
      .set({ attachmentFileId: fileId, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(leaveRequests.companyId, companyId), eq(leaveRequests.id, id)));
    await this.audit.record({
      entityType: 'leave_request',
      entityId: id,
      action: 'update',
      changes: { attachmentFileId: { from: request.attachmentFileId, to: fileId } },
    });
    return this.requireRow(companyId, id);
  }

  /** A presigned download URL of a request's attachment (visibility checked by the caller). */
  async attachmentUrl(companyId: string, request: LeaveRequestRow) {
    if (request.attachmentFileId === null) {
      throw notFoundProblem('This request has no attachment.');
    }
    const file = await this.files.findInCompany(companyId, request.attachmentFileId);
    if (file === undefined) {
      throw notFoundProblem('This request has no attachment.');
    }
    const { url, expiresAt } = await this.files.downloadUrl(file);
    return { url, expiresAt, fileName: file.originalName, mimeType: file.mimeType };
  }

  async requireRow(companyId: string, id: string): Promise<LeaveRequestRow> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveRequests)
      .where(and(eq(leaveRequests.companyId, companyId), eq(leaveRequests.id, id)));
    if (row === undefined) {
      throw notFoundProblem('No such leave request.');
    }
    return row;
  }

  async requireCancellation(companyId: string, id: string): Promise<LeaveCancellationRow> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveCancellations)
      .where(and(eq(leaveCancellations.companyId, companyId), eq(leaveCancellations.id, id)));
    if (row === undefined) {
      throw notFoundProblem('No such leave cancellation.');
    }
    return row;
  }

  async pendingCancellation(companyId: string, requestId: string) {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveCancellations)
      .where(
        and(
          eq(leaveCancellations.companyId, companyId),
          eq(leaveCancellations.leaveRequestId, requestId),
          eq(leaveCancellations.status, 'pending'),
        ),
      );
    return row;
  }

  async latestCancellation(companyId: string, requestId: string) {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveCancellations)
      .where(
        and(
          eq(leaveCancellations.companyId, companyId),
          eq(leaveCancellations.leaveRequestId, requestId),
        ),
      )
      .orderBy(desc(leaveCancellations.createdAt))
      .limit(1);
    return row;
  }

  /** Recomputes the attendance days of a request after the commit (ATT-13). */
  async recomputeAttendance(companyId: string, request: LeaveRequestRow): Promise<void> {
    await this.jobs.computeRange({
      companyId,
      employeeIds: [request.employeeId],
      from: request.startDate,
      to: request.endDate,
      refreshSchedule: false,
      reason: 'leave',
    });
  }

  /** The request if the signed-in user is its requester; `403 FORBIDDEN` or `404` otherwise. */
  private async requireOwn(companyId: string, id: string): Promise<LeaveRequestRow> {
    const request = await this.requireRow(companyId, id);
    const userId = currentUserId();
    const [employee] = await this.employees.rowsByIds(companyId, [request.employeeId]);
    if (employee === undefined || employee.userId !== userId) {
      throw new ProblemException({
        status: 403,
        code: 'FORBIDDEN',
        detail: 'Only the requester may do this.',
      });
    }
    return request;
  }

  /** `422 ATTACHMENT_INVALID` unless the file is the user's own completed request attachment. */
  private async requireAttachment(
    companyId: string,
    fileId: string,
    ownerUserId: string,
    hr: boolean,
    exceptRequestId?: string,
  ): Promise<void> {
    const file = await this.files.findInCompany(companyId, fileId);
    const [used] = await this.db
      .requireTransaction()
      .select({ id: leaveRequests.id })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.companyId, companyId),
          eq(leaveRequests.attachmentFileId, fileId),
          exceptRequestId === undefined ? undefined : ne(leaveRequests.id, exceptRequestId),
        ),
      )
      .limit(1);
    if (
      file === undefined ||
      file.purpose !== 'request_attachment' ||
      file.deletedAt !== null ||
      (!hr && file.ownerUserId !== ownerUserId && file.createdBy !== ownerUserId) ||
      used !== undefined
    ) {
      throw fieldProblem(
        'ATTACHMENT_INVALID',
        'attachmentFileId',
        'Not your request attachment, or already used.',
      );
    }
  }

  private async requireHandover(
    companyId: string,
    handoverId: string,
    requesterId: string,
  ): Promise<void> {
    const [row] = await this.employees.rowsByIds(companyId, [handoverId]);
    if (row === undefined || row.status !== 'active' || row.id === requesterId) {
      throw fieldProblem(
        'HANDOVER_INVALID',
        'handoverEmployeeId',
        'Choose another active employee.',
      );
    }
  }
}

function isExclusionViolation(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ('code' in current && current.code === '23P01') {
      return true;
    }
  }
  return false;
}

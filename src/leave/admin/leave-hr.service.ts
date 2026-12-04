import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalEngineService } from '../../approvals/engine/approval-engine.service';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem } from '../../common/problem/problems';
import type { EmployeeRow, LeaveRequestRow } from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { NotificationService } from '../../platform/notifications/notification.service';
import { NotificationTypes } from '../../platform/notifications/notification-types';
import { LeaveLedgerViews } from '../ledger/leave-ledger-views';
import { LeaveApprovalHandlers } from '../requests/leave-approval-handlers';
import type { Evaluation, LeaveRequestInput } from '../requests/leave-request-evaluator';
import { LeaveRequestsService, type SubmitInput } from '../requests/leave-requests.service';
import { LEAVE_ADMIN_NOTIFICATION_TYPES } from './leave-admin-notifications';

/**
 * HR's own leave actions (LEV-08), in the request's tenant transaction: leave recorded for an
 * employee (approved at once, no approval instance, usage and the attendance recompute through
 * `LeaveApprovalHandlers.applyApproval`) and its preview, and the cancellation of any pending or
 * approved leave.
 * Registers the LEV-08 notification types.
 */
@Injectable()
export class LeaveHrService implements OnModuleInit {
  constructor(
    private readonly types: NotificationTypes,
    private readonly requests: LeaveRequestsService,
    private readonly handlers: LeaveApprovalHandlers,
    private readonly ledgerViews: LeaveLedgerViews,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    @Inject(ApprovalEngineService) private readonly engine: ApprovalEngineService,
  ) {}

  onModuleInit(): void {
    this.types.register(...LEAVE_ADMIN_NOTIFICATION_TYPES);
  }

  /**
   * "Catat cuti pegawai": the LEV-04 rules without notice, backdating and the attachment
   * requirement, an approved request with `origin = hr`, its usage and `leave.request.recorded`.
   * A replay with the same key answers the original.
   */
  async record(
    companyId: string,
    employeeId: string,
    idempotencyKey: string,
    input: SubmitInput,
    hrNote: string,
  ): Promise<{ request: LeaveRequestRow; replayed: boolean }> {
    const employee = await this.activeEmployee(companyId, employeeId);
    const { request, replayed } = await this.requests.submit(companyId, idempotencyKey, input, {
      employee,
      hrNote,
    });
    if (replayed) {
      return { request, replayed };
    }
    const ledgerEntryIds = await this.handlers.applyApproval(companyId, request, {
      reasonCode: 'hr',
      locale: await this.locale(),
      // The evaluator has just checked the balance under the same employee lock.
      skipBalanceCheck: true,
    });
    await this.audit.record({
      entityType: 'leave_request',
      entityId: request.id,
      action: 'record',
      changes: createdValues({
        employeeId: request.employeeId,
        leaveTypeId: request.leaveTypeId,
        startDate: request.startDate,
        endDate: request.endDate,
        halfDayPart: request.halfDayPart,
        daysCount: request.daysCount,
        origin: 'hr',
      }),
      metadata: { hrNote, ledgerEntryIds },
    });
    await this.tell(companyId, employee, request, 'leave.request.recorded');
    return { request, replayed: false };
  }

  /**
   * The preview of "Catat cuti pegawai": the LEV-04 preview of the employee with the rules
   * {@link record} applies (no notice, backdating or attachment requirement; a type without
   * self-service is allowed). `404` outside the company, `409 EMPLOYMENT_ENDED` as in `record`.
   * Reads only.
   */
  async preview(
    companyId: string,
    employeeId: string,
    input: LeaveRequestInput,
  ): Promise<Evaluation> {
    const employee = await this.activeEmployee(companyId, employeeId);
    return this.requests.preview(companyId, input, { employee, hr: true });
  }

  /**
   * "Batalkan cuti" (LEV-08): a pending request through `ApprovalEngine.cancel` as the HR user with
   * `admin`; an approved one directly (its pending cancellation cancelled through the engine
   * first), with a full reversal, inactive days and `cancel_kind = hr`.
   */
  async cancel(companyId: string, id: string, reason: string): Promise<LeaveRequestRow> {
    const before = await this.requests.requireRow(companyId, id);
    const userId = currentUserId() ?? '';
    const actor = { type: 'user' as const, userId };
    let ledgerEntryIds: string[] = [];
    let cancellationId: string | null = null;
    if (before.status === 'pending' && before.approvalInstanceId !== null) {
      await this.engine.cancel({ instanceId: before.approvalInstanceId, actor, reason: 'admin' });
      await this.handlers.setStatus(companyId, id, { cancelReason: reason, updatedBy: userId });
    } else if (before.status === 'approved') {
      const pending = await this.requests.pendingCancellation(companyId, id);
      if (pending?.approvalInstanceId !== null && pending?.approvalInstanceId !== undefined) {
        await this.engine.cancel({
          instanceId: pending.approvalInstanceId,
          actor,
          reason: 'admin',
        });
        cancellationId = pending.id;
      }
      await this.employees.lockForUpdate(companyId, [before.employeeId]);
      const request = await this.requests.requireRow(companyId, id);
      if (request.status !== 'approved') {
        throw notCancellable();
      }
      ledgerEntryIds = await this.handlers.reverseAll(companyId, request, `reversal:${id}`, 'hr');
      await this.handlers.deactivate(companyId, id, null);
      await this.handlers.setStatus(companyId, id, {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelKind: 'hr',
        cancelReason: reason,
        updatedBy: userId,
      });
      await this.requests.recomputeAttendance(companyId, request);
    } else {
      throw notCancellable();
    }
    await this.audit.record({
      entityType: 'leave_request',
      entityId: id,
      action: 'hr_cancel',
      changes: { status: { from: before.status, to: 'cancelled' } },
      metadata: {
        reason,
        ledgerEntryIds,
        ...(cancellationId === null ? {} : { leaveCancellationId: cancellationId }),
      },
    });
    const [employee] = await this.employees.rowsByIds(companyId, [before.employeeId]);
    if (employee !== undefined) {
      await this.tell(companyId, employee, before, 'leave.request.cancelled_by_hr');
    }
    return this.requests.requireRow(companyId, id);
  }

  /** An employee of the company (`404` otherwise) whose employment has not ended. */
  private async activeEmployee(companyId: string, employeeId: string): Promise<EmployeeRow> {
    const employee = await this.ledgerViews.employee(companyId, employeeId);
    if (employee.status !== 'active') {
      throw conflictProblem('EMPLOYMENT_ENDED', 'This employment has ended.');
    }
    return employee;
  }

  private async tell(
    companyId: string,
    employee: EmployeeRow,
    request: LeaveRequestRow,
    type: 'leave.request.recorded' | 'leave.request.cancelled_by_hr',
  ): Promise<void> {
    if (employee.status !== 'active') {
      return;
    }
    const leaveType = await this.requests.evaluatedType(companyId, request.leaveTypeId);
    await this.notifications.notify({
      userId: employee.userId,
      companyId,
      type,
      payload: {
        requestId: request.id,
        startDate: request.startDate,
        endDate: request.endDate,
        leaveTypeName: leaveType.name,
      },
    });
  }

  private async locale(): Promise<'id' | 'en'> {
    const userId = currentUserId();
    return (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
  }
}

function notCancellable() {
  return conflictProblem(
    'LEAVE_REQUEST_NOT_CANCELLABLE',
    'Only a pending or approved leave request can be cancelled.',
  );
}

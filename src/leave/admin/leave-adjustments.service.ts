import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { type EmployeeRow, type LeaveLedgerRow, leaveLedger } from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { NotificationService } from '../../platform/notifications/notification.service';
import { LeaveBalancesService, type LeaveBalanceView } from '../balances/leave-balances.service';
import { LeaveFacts } from '../leave-facts';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { round2 } from '../ledger/ledger-rules';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { type LeaveYear, leaveYearOf, nextLeaveYear } from '../policies/policy-rules';
import { LeaveTypesService } from '../types/leave-types.service';
import { type AdjustmentReasonCode, adjustmentProblem, effectiveDateIn } from './admin-rules';

export interface AdjustmentInput {
  readonly leaveTypeId: string;
  readonly periodStart: string;
  readonly days: number;
  readonly reasonCode: AdjustmentReasonCode;
  readonly note: string;
}

const PERIOD_DETAILS = {
  LEAVE_PERIOD_CLOSED: 'This leave year is closed.',
  LEAVE_PERIOD_INVALID: "Choose the employee's current or next leave year.",
  LEAVE_ADJUSTMENT_REASON_INVALID: 'An ended employment takes a payout or a correction only.',
} as const;

/**
 * HR balance adjustments (LEV-08 "Sesuaikan saldo"), in the request's tenant transaction under the
 * employee lock: one `adjustment` row keyed `adjust:{Idempotency-Key}`, audited as
 * `leave_ledger_entry · create`, and `leave.balance.adjusted` for the employee. A balance below the
 * negative limit is allowed (the web asks first; the reconciliation reports it as a warning).
 */
@Injectable()
export class LeaveAdjustmentsService {
  constructor(
    private readonly db: DbContext,
    private readonly employees: EmployeeReader,
    private readonly types: LeaveTypesService,
    private readonly settings: LeaveSettingsService,
    private readonly ledger: LeaveLedgerService,
    private readonly balances: LeaveBalancesService,
    private readonly facts: LeaveFacts,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  async adjust(
    companyId: string,
    employeeId: string,
    idempotencyKey: string,
    input: AdjustmentInput,
  ): Promise<{ entry: LeaveLedgerRow; balance: LeaveBalanceView; replayed: boolean }> {
    const [employee] = await this.employees.lockForUpdate(companyId, [employeeId]);
    if (employee === undefined) {
      throw notFoundProblem('No such employee in this company.');
    }
    const key = `adjust:${idempotencyKey}`;
    const settings = await this.settings.of(companyId);
    const period = leaveYearOf(input.periodStart, settings.leaveYearBasis, employee.joinDate);
    const previous = await this.byKey(companyId, key);
    if (previous !== undefined) {
      return this.replay(companyId, employee, previous, input, period);
    }
    const { type, policy } = await this.types.row(companyId, input.leaveTypeId).catch(() => {
      throw fieldProblem('LEAVE_TYPE_NOT_FOUND', 'leaveTypeId', 'No such leave type.');
    });
    if (!policy.tracksBalance) {
      throw fieldProblem(
        'LEAVE_TYPE_NOT_TRACKED',
        'leaveTypeId',
        'This leave type has no balance to adjust.',
      );
    }
    const today = await this.balances.todayOf(companyId, employee);
    const current = leaveYearOf(today, settings.leaveYearBasis, employee.joinDate);
    const endPeriod =
      employee.status === 'ended'
        ? leaveYearOf(employee.endDate ?? today, settings.leaveYearBasis, employee.joinDate)
        : null;
    const problem = adjustmentProblem({
      period,
      current,
      next: nextLeaveYear(current, settings.leaveYearBasis, employee.joinDate),
      endPeriod,
      reasonCode: input.reasonCode,
    });
    if (problem !== null) {
      throw new ProblemException({
        status: problem.status,
        code: problem.code,
        detail: PERIOD_DETAILS[problem.code],
        ...(problem.status === 422
          ? {
              errors: [
                {
                  path:
                    problem.code === 'LEAVE_ADJUSTMENT_REASON_INVALID'
                      ? 'reasonCode'
                      : 'periodStart',
                  code: problem.code,
                  message: PERIOD_DETAILS[problem.code],
                },
              ],
            }
          : { extensions: { periodStart: period.start } }),
      });
    }
    if (
      input.reasonCode === 'opening_balance' &&
      (await this.facts.openingBalances(companyId, [employee.id])).has(`${employee.id}|${type.id}`)
    ) {
      throw conflictProblem(
        'OPENING_BALANCE_EXISTS',
        'This employee already has an opening balance of this leave type.',
      );
    }
    const [entry] = await this.ledger.append(companyId, [
      {
        employeeId: employee.id,
        leaveTypeId: type.id,
        period,
        entryType: 'adjustment',
        days: input.days,
        effectiveDate: effectiveDateIn(period, today, employee.endDate),
        reasonCode: input.reasonCode,
        note: input.note,
        key,
      },
    ]);
    if (entry === undefined) {
      // The same key was written meanwhile (another employee's request): compare with it.
      const raced = await this.byKey(companyId, key);
      if (raced === undefined) {
        throw new Error('leave_ledger insert wrote nothing');
      }
      return this.replay(companyId, employee, raced, input, period);
    }
    await this.audit.record({
      entityType: 'leave_ledger_entry',
      entityId: entry.id,
      action: 'create',
      changes: createdValues({
        employeeId: employee.id,
        leaveTypeId: type.id,
        periodStart: period.start,
        entryType: 'adjustment',
        days: entry.days,
        effectiveDate: entry.effectiveDate,
        reasonCode: input.reasonCode,
      }),
      metadata: { note: input.note, ledgerEntryIds: [entry.id] },
    });
    if (employee.status === 'active') {
      await this.notifications.notify({
        userId: employee.userId,
        companyId,
        type: 'leave.balance.adjusted',
        payload: {
          leaveTypeId: type.id,
          leaveTypeName: type.name,
          days: entry.days,
          periodStart: period.start,
        },
      });
    }
    return {
      entry,
      balance: await this.balanceOf(companyId, employee, type.id, period),
      replayed: false,
    };
  }

  private async replay(
    companyId: string,
    employee: EmployeeRow,
    previous: LeaveLedgerRow,
    input: AdjustmentInput,
    period: LeaveYear,
  ) {
    if (
      previous.employeeId !== employee.id ||
      previous.leaveTypeId !== input.leaveTypeId ||
      previous.periodStart !== period.start ||
      previous.days !== round2(input.days) ||
      previous.reasonCode !== input.reasonCode ||
      previous.note !== input.note
    ) {
      throw conflictProblem(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was used for another request.',
      );
    }
    return {
      entry: previous,
      balance: await this.balanceOf(companyId, employee, previous.leaveTypeId, period),
      replayed: true,
    };
  }

  private async balanceOf(
    companyId: string,
    employee: EmployeeRow,
    leaveTypeId: string,
    period: LeaveYear,
  ): Promise<LeaveBalanceView> {
    const [balance] =
      (
        await this.balances.ofEmployees(companyId, [employee], {
          periodDate: period.start,
          leaveTypeIds: [leaveTypeId],
          includeIneligible: true,
        })
      ).get(employee.id) ?? [];
    if (balance === undefined) {
      throw new Error('The adjusted balance could not be read');
    }
    return balance;
  }

  private async byKey(companyId: string, key: string): Promise<LeaveLedgerRow | undefined> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveLedger)
      .where(and(eq(leaveLedger.companyId, companyId), eq(leaveLedger.idempotencyKey, key)));
    return row;
  }
}

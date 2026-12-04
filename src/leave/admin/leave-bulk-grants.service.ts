import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { requestHash } from '../../attendance/clock/clock-rules';
import { AttendanceTimezone } from '../../attendance/time/attendance-timezone';
import { localDateOf } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type BulkGrantMode,
  type EmployeeRow,
  type LeaveBulkGrantRow,
  leaveBulkGrants,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { NotificationService } from '../../platform/notifications/notification.service';
import { LeaveLedgerService, type NewLedgerEntry } from '../ledger/leave-ledger.service';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { type LeaveYear, leaveYearOf } from '../policies/policy-rules';
import { LeaveTypesService, toPolicy } from '../types/leave-types.service';
import {
  type BulkGrantPlan,
  bulkGrantPlan,
  effectiveDateIn,
  MAX_BULK_GRANT_EMPLOYEES,
} from './admin-rules';

export interface BulkGrantInput {
  readonly leaveTypeId: string;
  readonly periodStart: string;
  readonly mode: BulkGrantMode;
  readonly days?: number | null | undefined;
  readonly employeeIds?: readonly string[] | undefined;
  readonly departmentId?: string | undefined;
}

export interface BulkGrantItem {
  readonly employee: EmployeeRow;
  readonly fullName: string;
  readonly period: LeaveYear;
  readonly plan: BulkGrantPlan;
}

/** The last date `employmentsOverlapping` can take: every current and future employment. */
const FAR_FUTURE = '9999-12-31';

/**
 * Bulk grants (LEV-08 "Beri hak cuti massal"), synchronous for at most 1,000 employees, in the
 * request's tenant transaction. Policy mode writes the accrual tick's own entries with its keys (so
 * the tick never grants that year again) and notifies nobody; fixed mode writes `adjustment` rows
 * with `extra_grant`, keyed `bulk:{bulkGrantId}:{employeeId}`, and `leave.balance.adjusted` in the
 * app only. The confirmed grant is a `leave_bulk_grants` row, audited with each employee's entries.
 */
@Injectable()
export class LeaveBulkGrantsService {
  constructor(
    private readonly db: DbContext,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly types: LeaveTypesService,
    private readonly settings: LeaveSettingsService,
    private readonly ledger: LeaveLedgerService,
    private readonly timezone: AttendanceTimezone,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  /** Each selected employee with their days, or a skip reason, by name. */
  async preview(companyId: string, input: BulkGrantInput): Promise<BulkGrantItem[]> {
    return this.plan(companyId, input, false);
  }

  /** Confirms a bulk grant. A replay with the same key and body answers the original. */
  async create(
    companyId: string,
    idempotencyKey: string,
    input: BulkGrantInput & { readonly note: string },
  ): Promise<{ grant: LeaveBulkGrantRow; replayed: boolean }> {
    const hash = requestHash({ ...input, employeeIds: input.employeeIds ?? null });
    const tx = this.db.requireTransaction();
    const previous = await this.byKey(companyId, idempotencyKey);
    if (previous !== undefined) {
      if (!previous.requestHash.equals(hash)) {
        throw conflictProblem(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for another request.',
        );
      }
      return { grant: previous, replayed: true };
    }
    const items = await this.plan(companyId, input, true);
    const granted = items.filter((item) => item.plan.kind === 'grant');
    if (granted.length === 0) {
      throw new ProblemException({
        status: 422,
        code: 'BULK_GRANT_EMPTY',
        detail: 'No selected employee would receive days.',
      });
    }
    const actor = currentUserId();
    const [grant] = await tx
      .insert(leaveBulkGrants)
      .values({
        companyId,
        leaveTypeId: input.leaveTypeId,
        periodStart: input.periodStart,
        mode: input.mode,
        days: input.mode === 'fixed' ? (input.days ?? null) : null,
        note: input.note,
        employeeCount: granted.length,
        skippedCount: items.length - granted.length,
        idempotencyKey,
        requestHash: hash,
        createdBy: actor,
      })
      .onConflictDoNothing({ target: [leaveBulkGrants.companyId, leaveBulkGrants.idempotencyKey] })
      .returning();
    if (grant === undefined) {
      // The same key was confirmed meanwhile.
      const raced = await this.byKey(companyId, idempotencyKey);
      if (raced === undefined || !raced.requestHash.equals(hash)) {
        throw conflictProblem(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was used for another request.',
        );
      }
      return { grant: raced, replayed: true };
    }
    const type = await this.types.row(companyId, input.leaveTypeId);
    const zoneOf = await this.timezone.resolver(companyId);
    const now = new Date();
    const written: { employeeId: string; days: number; ledgerEntryIds: string[] }[] = [];
    for (const item of granted) {
      if (item.plan.kind !== 'grant') {
        continue;
      }
      const { employee, period } = item;
      const entries: NewLedgerEntry[] =
        input.mode === 'policy'
          ? item.plan.entries.map((entry) => ({
              employeeId: employee.id,
              leaveTypeId: type.type.id,
              period: entry.period,
              entryType: entry.entryType,
              days: entry.days,
              effectiveDate: entry.effectiveDate,
              expiresOn: entry.expiresOn ?? null,
              bulkGrantId: grant.id,
              key: entry.key,
            }))
          : [
              {
                employeeId: employee.id,
                leaveTypeId: type.type.id,
                period,
                entryType: 'adjustment',
                days: item.plan.days,
                effectiveDate: effectiveDateIn(
                  period,
                  localDateOf(zoneOf(employee), now),
                  employee.endDate,
                ),
                reasonCode: 'extra_grant',
                note: input.note,
                bulkGrantId: grant.id,
                key: `bulk:${grant.id}:${employee.id}`,
              },
            ];
      const rows = await this.ledger.append(companyId, entries);
      written.push({
        employeeId: employee.id,
        days: item.plan.days,
        ledgerEntryIds: rows.map((row) => row.id),
      });
    }
    if (input.mode === 'fixed') {
      await this.notifications.notifyMany(
        granted.map((item) => ({
          userId: item.employee.userId,
          companyId,
          type: 'leave.balance.adjusted',
          payload: {
            leaveTypeId: type.type.id,
            leaveTypeName: type.type.name,
            days: item.plan.kind === 'grant' ? item.plan.days : 0,
            periodStart: item.period.start,
          },
          channels: ['in_app'],
        })),
      );
    }
    await this.audit.record({
      entityType: 'leave_bulk_grant',
      entityId: grant.id,
      action: 'create',
      changes: createdValues({
        leaveTypeId: input.leaveTypeId,
        periodStart: input.periodStart,
        mode: input.mode,
        days: grant.days,
        employeeCount: grant.employeeCount,
        skippedCount: grant.skippedCount,
      }),
      metadata: {
        note: input.note,
        employees: written,
        skipped: items.flatMap((item) =>
          item.plan.kind === 'skip'
            ? [{ employeeId: item.employee.id, skipReason: item.plan.reason }]
            : [],
        ),
      },
    });
    return { grant, replayed: false };
  }

  /** The plan per selected employee (locked when confirming), by name. */
  private async plan(
    companyId: string,
    input: BulkGrantInput,
    lock: boolean,
  ): Promise<BulkGrantItem[]> {
    const found = await this.types.row(companyId, input.leaveTypeId).catch(() => {
      throw fieldProblem('LEAVE_TYPE_NOT_FOUND', 'leaveTypeId', 'No such leave type.');
    });
    const policy = toPolicy(found.policy);
    if (!policy.tracksBalance || found.type.archivedAt !== null) {
      throw fieldProblem(
        'LEAVE_TYPE_NOT_TRACKED',
        'leaveTypeId',
        'Choose an active leave type with a balance.',
      );
    }
    if (
      input.mode === 'policy' &&
      (policy.accrualMethod === 'none' || policy.entitlementDays === null)
    ) {
      throw fieldProblem(
        'LEAVE_POLICY_NO_GRANT',
        'mode',
        'The policy of this leave type grants nothing; use a fixed number of days.',
      );
    }
    const selected = await this.select(companyId, input);
    if (selected.length > MAX_BULK_GRANT_EMPLOYEES) {
      throw new ProblemException({
        status: 422,
        code: 'BULK_GRANT_TOO_MANY',
        detail: `A bulk grant covers at most ${MAX_BULK_GRANT_EMPLOYEES} employees.`,
        extensions: { count: selected.length, maxEmployees: MAX_BULK_GRANT_EMPLOYEES },
      });
    }
    const ids = selected.map((row) => row.id);
    const rows = lock ? await this.employees.lockForUpdate(companyId, ids) : selected;
    const settings = await this.settings.of(companyId);
    const ledgerRows = (await this.ledger.rowsOfEmployees(companyId, ids)).filter(
      (row) => row.leaveTypeId === found.type.id,
    );
    const names = new Map(
      (await this.users.findMany(rows.map((row) => row.userId))).map((user) => [
        user.id,
        user.fullName,
      ]),
    );
    return rows
      .map((employee) => {
        const period = leaveYearOf(input.periodStart, settings.leaveYearBasis, employee.joinDate);
        return {
          employee,
          fullName: names.get(employee.userId) ?? '—',
          period,
          plan: bulkGrantPlan({
            mode: input.mode,
            fixedDays: input.days ?? null,
            employee,
            leaveTypeId: found.type.id,
            policy,
            basis: settings.leaveYearBasis,
            startDate: settings.leaveStartDate,
            period,
            rows: ledgerRows.filter((row) => row.employeeId === employee.id),
          }),
        };
      })
      .sort(
        (a, b) =>
          a.fullName.localeCompare(b.fullName) || a.employee.id.localeCompare(b.employee.id),
      );
  }

  /** The picker's employees (any status), a department's active ones, or every active one. */
  private async select(companyId: string, input: BulkGrantInput): Promise<EmployeeRow[]> {
    if (input.employeeIds !== undefined) {
      const ids = [...new Set(input.employeeIds)];
      const rows = await this.employees.rowsByIds(companyId, ids);
      if (rows.length !== ids.length) {
        throw fieldProblem(
          'EMPLOYEE_NOT_FOUND',
          'employeeIds',
          'Some employees are not in this company.',
        );
      }
      return rows;
    }
    const today = localDateOf(await this.timezone.ofCompany(companyId), new Date());
    return (await this.employees.employmentsOverlapping(companyId, today, FAR_FUTURE)).filter(
      (row) =>
        row.status === 'active' &&
        (input.departmentId === undefined || row.departmentId === input.departmentId),
    );
  }

  private async byKey(companyId: string, key: string): Promise<LeaveBulkGrantRow | undefined> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveBulkGrants)
      .where(
        and(eq(leaveBulkGrants.companyId, companyId), eq(leaveBulkGrants.idempotencyKey, key)),
      );
    return row;
  }
}

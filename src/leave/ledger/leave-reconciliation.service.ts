import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, lt } from 'drizzle-orm';
import { localDateOf, localHourOf } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import {
  type LeaveReconciliationRunRow,
  leaveReconciliationRuns,
  type ReconciliationIssue,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { LeaveFacts } from '../leave-facts';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { leaveYearOf } from '../policies/policy-rules';
import { LeaveAccrualTick } from './leave-accrual-tick';
import { LeaveLedgerService } from './leave-ledger.service';
import { round2 } from './ledger-rules';

export const RECONCILE_LOCAL_HOUR = 3;
const MAX_ISSUES = 500;
const RETENTION_DAYS = 90;

/** More checks from the request side (LEV-04, LEV-05): approved usage, cancelled refunds. */
export interface ReconciliationCheck {
  check(companyId: string, today: string): Promise<ReconciliationIssue[]>;
}

/**
 * The ledger reconciliation (LEV-03): every invariant checked for every employment and tracked
 * type, stored in `leave_reconciliation_runs` and audited. Errors fail the CLI; warnings do not.
 */
@Injectable()
export class LeaveReconciliationService {
  private readonly logger = new Logger(LeaveReconciliationService.name);
  private readonly checks: ReconciliationCheck[] = [];

  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly employees: EmployeeReader,
    private readonly ledger: LeaveLedgerService,
    private readonly settings: LeaveSettingsService,
    private readonly facts: LeaveFacts,
    private readonly tick: LeaveAccrualTick,
    private readonly audit: AuditService,
  ) {}

  registerCheck(check: ReconciliationCheck): void {
    this.checks.push(check);
  }

  async dueCompanies(now: Date): Promise<string[]> {
    return (await this.companies.all({ activeOnly: true }))
      .filter((company) => localHourOf(company.defaultTimezone, now) === RECONCILE_LOCAL_HOUR)
      .map((company) => company.id);
  }

  /** Starts a run row (for "Jalankan sekarang", completed by the job). */
  async start(companyId: string, trigger: 'schedule' | 'manual' | 'cli'): Promise<string> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .insert(leaveReconciliationRuns)
        .values({ companyId, trigger, createdBy: currentUserId() })
        .returning({ id: leaveReconciliationRuns.id });
      if (row === undefined) {
        throw new Error('insert into leave_reconciliation_runs returned nothing');
      }
      return row.id;
    });
  }

  /** Runs the check for a company, completing `runId` or a new run. */
  async run(
    companyId: string,
    trigger: 'schedule' | 'manual' | 'cli',
    runId?: string,
    now: Date = new Date(),
  ): Promise<LeaveReconciliationRunRow> {
    const id = runId ?? (await this.start(companyId, trigger));
    const company = await this.companies.require(companyId);
    const today = localDateOf(company.defaultTimezone, now);
    const { issues, checked } = await this.db.withTenant(companyId, () =>
      this.check(companyId, today),
    );
    for (const check of this.checks) {
      issues.push(...(await this.db.withTenant(companyId, () => check.check(companyId, today))));
    }
    const errors = issues.filter((issue) => issue.severity === 'error').length;
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .update(leaveReconciliationRuns)
        .set({
          status: 'completed',
          finishedAt: new Date(),
          checkedCount: checked,
          issueCount: issues.length,
          errorCount: errors,
          issues: issues.slice(0, MAX_ISSUES),
        })
        .where(
          and(eq(leaveReconciliationRuns.companyId, companyId), eq(leaveReconciliationRuns.id, id)),
        )
        .returning();
      await this.audit.record({
        entityType: 'leave_ledger',
        action: 'reconcile',
        ...(trigger === 'manual' ? {} : { asSystem: true }),
        metadata: { runId: id, trigger, checked, issueCount: issues.length, errorCount: errors },
      });
      await tx
        .delete(leaveReconciliationRuns)
        .where(
          and(
            eq(leaveReconciliationRuns.companyId, companyId),
            lt(
              leaveReconciliationRuns.startedAt,
              new Date(now.getTime() - RETENTION_DAYS * 86_400_000),
            ),
          ),
        );
      if (row === undefined) {
        throw new Error('The reconciliation run vanished');
      }
      if (errors > 0) {
        this.logger.warn(`Leave reconciliation found ${errors} errors in company ${companyId}`);
      }
      return row;
    });
  }

  async latest(companyId: string): Promise<LeaveReconciliationRunRow | undefined> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(leaveReconciliationRuns)
      .where(eq(leaveReconciliationRuns.companyId, companyId))
      .orderBy(desc(leaveReconciliationRuns.startedAt))
      .limit(1);
    return row;
  }

  /** The ledger invariants 3 to 6 (LEV-03); 1 and 2 come from the request checks. */
  private async check(
    companyId: string,
    today: string,
  ): Promise<{ issues: ReconciliationIssue[]; checked: number }> {
    const settings = await this.settings.of(companyId);
    const types = await this.tick.trackedTypes(companyId);
    const employments = await this.employees.employmentsOverlapping(
      companyId,
      '0001-01-01',
      '9999-12-31',
    );
    const rows = await this.ledger.rowsOfEmployees(
      companyId,
      employments.map((employee) => employee.id),
    );
    const issues: ReconciliationIssue[] = [];
    const issue = (
      code: string,
      severity: 'error' | 'warning',
      employeeId: string,
      leaveTypeId: string,
      periodStart: string | null,
      detail: string,
    ) => issues.push({ code, severity, employeeId, leaveTypeId, periodStart, detail });
    let checked = 0;
    for (const employee of employments) {
      for (const type of types) {
        const own = rows.filter(
          (row) => row.employeeId === employee.id && row.leaveTypeId === type.id,
        );
        if (own.length === 0) {
          continue;
        }
        checked += 1;
        for (const row of own) {
          if (
            (row.entryType === 'usage' || row.entryType === 'reversal') &&
            row.leaveRequestId === null
          ) {
            issue(
              'missing_request',
              'error',
              employee.id,
              type.id,
              row.periodStart,
              `Row ${row.id} has no request.`,
            );
          }
          if (row.entryType === 'adjustment' && (row.note === null || row.note.trim() === '')) {
            issue(
              'missing_note',
              'error',
              employee.id,
              type.id,
              row.periodStart,
              `Adjustment ${row.id} has no note.`,
            );
          }
          const expected = leaveYearOf(
            row.effectiveDate,
            settings.leaveYearBasis,
            employee.joinDate,
          );
          if (expected.start !== row.periodStart) {
            const grant = row.entryType === 'grant' || row.entryType === 'accrual';
            issue(
              grant ? 'join_date_changed' : 'period_mismatch',
              grant ? 'warning' : 'error',
              employee.id,
              type.id,
              row.periodStart,
              `Row ${row.id} dated ${row.effectiveDate} belongs to the leave year from ${expected.start}.`,
            );
          }
        }
        const periods = new Map<string, { end: string; sum: number }>();
        for (const row of own) {
          const item = periods.get(row.periodStart) ?? { end: row.periodEnd, sum: 0 };
          item.sum = round2(item.sum + row.days);
          periods.set(row.periodStart, item);
        }
        const pending = await this.facts.pendingDays(companyId, employee.id, type.id);
        for (const [start, item] of periods) {
          const remaining = round2(item.sum - (pending.get(start) ?? 0));
          if (employee.status === 'active' && item.end < today && remaining !== 0) {
            issue(
              'closed_year_not_zero',
              'error',
              employee.id,
              type.id,
              start,
              `The closed leave year leaves ${remaining} days.`,
            );
          }
          if (round2(item.sum - (pending.get(start) ?? 0)) < -type.policy.negativeLimitDays) {
            issue(
              'below_negative_limit',
              'warning',
              employee.id,
              type.id,
              start,
              `The balance is ${item.sum}.`,
            );
          }
        }
      }
    }
    return { issues, checked };
  }
}

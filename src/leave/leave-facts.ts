import { Injectable } from '@nestjs/common';
import { and, count, countDistinct, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { DbContext } from '../db/db-context';
import { leaveLedger, leaveRequestDays, leaveRequests } from '../db/schema';

/** A row that records an opening balance (LEV-08): by hand, or from an import. */
const openingBalanceRow = or(
  eq(leaveLedger.reasonCode, 'opening_balance'),
  sql`${leaveLedger.balanceImportId} is not null`,
);

/**
 * Facts about a company's leave that several rules need (LEV-01 to LEV-03): usage counts, the
 * settings locks, and the pending days that leave years reserve. Read in the current tenant
 * transaction.
 */
@Injectable()
export class LeaveFacts {
  constructor(private readonly db: DbContext) {}

  /** Pending requests per type. */
  async pendingRequestCounts(companyId: string): Promise<Map<string, number>> {
    const rows = await this.db
      .requireTransaction()
      .select({ typeId: leaveRequests.leaveTypeId, value: count() })
      .from(leaveRequests)
      .where(and(eq(leaveRequests.companyId, companyId), eq(leaveRequests.status, 'pending')))
      .groupBy(leaveRequests.leaveTypeId);
    return new Map(rows.map((row) => [row.typeId, row.value]));
  }

  /** Employees with ledger rows, per type. */
  async balanceHolderCounts(companyId: string): Promise<Map<string, number>> {
    const rows = await this.db
      .requireTransaction()
      .select({ typeId: leaveLedger.leaveTypeId, value: countDistinct(leaveLedger.employeeId) })
      .from(leaveLedger)
      .where(eq(leaveLedger.companyId, companyId))
      .groupBy(leaveLedger.leaveTypeId);
    return new Map(rows.map((row) => [row.typeId, row.value]));
  }

  async typeHasLedger(companyId: string, leaveTypeId: string): Promise<boolean> {
    return this.exists(
      and(eq(leaveLedger.companyId, companyId), eq(leaveLedger.leaveTypeId, leaveTypeId)),
    );
  }

  /** Any ledger entry: the leave-year basis is locked. */
  async hasLedger(companyId: string): Promise<boolean> {
    return this.db.withTenant(companyId, () => this.exists(eq(leaveLedger.companyId, companyId)));
  }

  /** Any grant, accrual or opening balance: the start date is locked. */
  async hasGrants(companyId: string): Promise<boolean> {
    return this.db.withTenant(companyId, () =>
      this.exists(
        and(
          eq(leaveLedger.companyId, companyId),
          or(
            inArray(leaveLedger.entryType, ['grant', 'accrual']),
            eq(leaveLedger.reasonCode, 'opening_balance'),
            sql`${leaveLedger.balanceImportId} is not null`,
          ),
        ),
      ),
    );
  }

  /** LEV-08: any opening balance (an `opening_balance` adjustment or an imported row). */
  async hasOpeningBalance(companyId: string): Promise<boolean> {
    return this.db.withTenant(companyId, () =>
      this.exists(and(eq(leaveLedger.companyId, companyId), openingBalanceRow)),
    );
  }

  /**
   * LEV-08: the employees and types that already have an opening balance, as
   * `employeeId|leaveTypeId` (all of the company's when no employee is given).
   */
  async openingBalances(companyId: string, employeeIds?: readonly string[]): Promise<Set<string>> {
    if (employeeIds !== undefined && employeeIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .requireTransaction()
      .selectDistinct({ employeeId: leaveLedger.employeeId, leaveTypeId: leaveLedger.leaveTypeId })
      .from(leaveLedger)
      .where(
        and(
          eq(leaveLedger.companyId, companyId),
          openingBalanceRow,
          employeeIds === undefined ? undefined : inArray(leaveLedger.employeeId, [...employeeIds]),
        ),
      );
    return new Set(rows.map((row) => `${row.employeeId}|${row.leaveTypeId}`));
  }

  /** Pending counted days of an employee and type, by leave year (LEV-03, LEV-04). */
  async pendingDays(
    companyId: string,
    employeeId: string,
    leaveTypeId: string,
    excludeRequestId?: string,
  ): Promise<Map<string, number>> {
    const rows = await this.pendingRows(companyId, employeeId, leaveTypeId, excludeRequestId);
    const sums = new Map<string, number>();
    for (const row of rows) {
      sums.set(
        row.periodStart,
        Math.round(((sums.get(row.periodStart) ?? 0) + row.amount) * 100) / 100,
      );
    }
    return sums;
  }

  /** Pending counted days of a leave year dated on or before `date` (carried-days expiry). */
  async pendingDaysUpTo(
    companyId: string,
    employeeId: string,
    leaveTypeId: string,
    periodStart: string,
    date: string,
  ): Promise<number> {
    const rows = await this.pendingRows(companyId, employeeId, leaveTypeId);
    return (
      Math.round(
        rows
          .filter((row) => row.periodStart === periodStart && row.date <= date)
          .reduce((sum, row) => sum + row.amount, 0) * 100,
      ) / 100
    );
  }

  private pendingRows(
    companyId: string,
    employeeId: string,
    leaveTypeId: string,
    excludeRequestId?: string,
  ) {
    return this.db
      .requireTransaction()
      .select({
        periodStart: leaveRequestDays.periodStart,
        date: leaveRequestDays.date,
        amount: leaveRequestDays.amount,
      })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.employeeId, employeeId),
          eq(leaveRequests.leaveTypeId, leaveTypeId),
          eq(leaveRequests.status, 'pending'),
          eq(leaveRequestDays.active, true),
          excludeRequestId === undefined ? undefined : ne(leaveRequests.id, excludeRequestId),
        ),
      );
  }

  private async exists(condition: ReturnType<typeof and>): Promise<boolean> {
    const [row] = await this.db
      .requireTransaction()
      .select({ id: leaveLedger.id })
      .from(leaveLedger)
      .where(condition)
      .limit(1);
    return row !== undefined;
  }
}

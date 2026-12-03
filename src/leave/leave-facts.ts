import { Injectable } from '@nestjs/common';
import { and, countDistinct, eq, inArray, or, sql } from 'drizzle-orm';
import { DbContext } from '../db/db-context';
import { leaveLedger } from '../db/schema';

/**
 * Facts about a company's leave that several rules need (LEV-01 to LEV-03): usage counts, the
 * settings locks, and the pending days that leave years reserve. Read in the current tenant
 * transaction.
 */
@Injectable()
export class LeaveFacts {
  constructor(private readonly db: DbContext) {}

  async pendingRequestCounts(_companyId: string): Promise<Map<string, number>> {
    return new Map();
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

  /** Pending counted days of an employee and type, by leave year (LEV-04 fills it in). */
  async pendingDays(
    _companyId: string,
    _employeeId: string,
    _leaveTypeId: string,
  ): Promise<Map<string, number>> {
    return new Map();
  }

  /** Pending counted days of a leave year dated on or before `date` (LEV-04 fills it in). */
  async pendingDaysUpTo(
    _companyId: string,
    _employeeId: string,
    _leaveTypeId: string,
    _periodStart: string,
    _date: string,
  ): Promise<number> {
    return 0;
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

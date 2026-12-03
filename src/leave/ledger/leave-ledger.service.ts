import { Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import {
  type LeaveLedgerRow,
  type LedgerEntryType,
  type LedgerReasonCode,
  leaveLedger,
} from '../../db/schema';
import type { LeaveYear } from '../policies/policy-rules';
import { round2 } from './ledger-rules';

export interface NewLedgerEntry {
  readonly employeeId: string;
  readonly leaveTypeId: string;
  readonly period: LeaveYear;
  readonly entryType: LedgerEntryType;
  readonly days: number;
  readonly effectiveDate: string;
  readonly expiresOn?: string | null;
  readonly reasonCode?: LedgerReasonCode | null;
  readonly note?: string | null;
  readonly leaveRequestId?: string | null;
  readonly leaveCancellationId?: string | null;
  readonly bulkGrantId?: string | null;
  readonly balanceImportId?: string | null;
  readonly key: string;
}

/**
 * The leave ledger (LEV-03): append-only rows; a balance is always the sum of rows. Every write
 * carries an idempotency key, so a repeated write is a no-op. Runs in the caller's tenant
 * transaction; writers lock the employee row first.
 */
@Injectable()
export class LeaveLedgerService {
  constructor(private readonly db: DbContext) {}

  /** Appends entries; returns the rows actually written (a known key writes nothing). */
  async append(companyId: string, entries: readonly NewLedgerEntry[]): Promise<LeaveLedgerRow[]> {
    const rows = entries.filter((entry) => round2(entry.days) !== 0);
    if (rows.length === 0) {
      return [];
    }
    const actor = currentUserId();
    return this.db
      .requireTransaction()
      .insert(leaveLedger)
      .values(
        rows.map((entry) => ({
          companyId,
          employeeId: entry.employeeId,
          leaveTypeId: entry.leaveTypeId,
          periodStart: entry.period.start,
          periodEnd: entry.period.end,
          entryType: entry.entryType,
          days: round2(entry.days),
          effectiveDate: entry.effectiveDate,
          expiresOn: entry.expiresOn ?? null,
          reasonCode: entry.reasonCode ?? null,
          note: entry.note ?? null,
          leaveRequestId: entry.leaveRequestId ?? null,
          leaveCancellationId: entry.leaveCancellationId ?? null,
          bulkGrantId: entry.bulkGrantId ?? null,
          balanceImportId: entry.balanceImportId ?? null,
          idempotencyKey: entry.key,
          createdBy: actor,
        })),
      )
      .onConflictDoNothing({ target: [leaveLedger.companyId, leaveLedger.idempotencyKey] })
      .returning();
  }

  /** Every row of an employee and type, oldest first. */
  async rowsOf(
    companyId: string,
    employeeId: string,
    leaveTypeId: string,
  ): Promise<LeaveLedgerRow[]> {
    return this.db
      .requireTransaction()
      .select()
      .from(leaveLedger)
      .where(
        and(
          eq(leaveLedger.companyId, companyId),
          eq(leaveLedger.employeeId, employeeId),
          eq(leaveLedger.leaveTypeId, leaveTypeId),
        ),
      )
      .orderBy(asc(leaveLedger.effectiveDate), asc(leaveLedger.createdAt), asc(leaveLedger.id));
  }

  /** Rows of several employees (any type), for batch jobs and reports. */
  async rowsOfEmployees(
    companyId: string,
    employeeIds: readonly string[],
  ): Promise<LeaveLedgerRow[]> {
    if (employeeIds.length === 0) {
      return [];
    }
    return this.db
      .requireTransaction()
      .select()
      .from(leaveLedger)
      .where(
        and(
          eq(leaveLedger.companyId, companyId),
          inArray(leaveLedger.employeeId, [...employeeIds]),
        ),
      )
      .orderBy(asc(leaveLedger.effectiveDate), asc(leaveLedger.createdAt), asc(leaveLedger.id));
  }

  /** Rows written for a request (approval, cancellation, recount). */
  async rowsOfRequest(companyId: string, leaveRequestId: string): Promise<LeaveLedgerRow[]> {
    return this.db
      .requireTransaction()
      .select()
      .from(leaveLedger)
      .where(
        and(eq(leaveLedger.companyId, companyId), eq(leaveLedger.leaveRequestId, leaveRequestId)),
      )
      .orderBy(asc(leaveLedger.createdAt), asc(leaveLedger.id));
  }

  /** The balance of a leave year: the sum of its rows. */
  async balance(
    companyId: string,
    employeeId: string,
    leaveTypeId: string,
    periodStart: string,
  ): Promise<number> {
    const [row] = await this.db
      .requireTransaction()
      .select({ value: sql<string>`coalesce(sum(${leaveLedger.days}), 0)` })
      .from(leaveLedger)
      .where(
        and(
          eq(leaveLedger.companyId, companyId),
          eq(leaveLedger.employeeId, employeeId),
          eq(leaveLedger.leaveTypeId, leaveTypeId),
          eq(leaveLedger.periodStart, periodStart),
        ),
      );
    return round2(Number(row?.value ?? 0));
  }

  /** Which idempotency keys of the company already exist. */
  async existingKeys(companyId: string, keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .requireTransaction()
      .select({ key: leaveLedger.idempotencyKey })
      .from(leaveLedger)
      .where(
        and(eq(leaveLedger.companyId, companyId), inArray(leaveLedger.idempotencyKey, [...keys])),
      );
    return new Set(rows.map((row) => row.key));
  }
}

/** The sum of rows' days, by leave year. */
export function sumByPeriod(rows: readonly LeaveLedgerRow[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const row of rows) {
    sums.set(row.periodStart, round2((sums.get(row.periodStart) ?? 0) + row.days));
  }
  return sums;
}

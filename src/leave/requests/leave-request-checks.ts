import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import {
  leaveLedger,
  leaveRequestDays,
  leaveRequests,
  type ReconciliationIssue,
} from '../../db/schema';
import { LeaveReconciliationService } from '../ledger/leave-reconciliation.service';
import { round2 } from '../ledger/ledger-rules';

/**
 * The request invariants of the reconciliation (LEV-03, 1 and 2): an approved request's rows equal
 * its active counted days in each leave year; pending, rejected and withdrawn requests have no rows;
 * a cancelled request's rows sum to zero.
 */
@Injectable()
export class LeaveRequestChecks implements OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly reconciliation: LeaveReconciliationService,
  ) {}

  onModuleInit(): void {
    this.reconciliation.registerCheck({ check: (companyId) => this.check(companyId) });
  }

  async check(companyId: string): Promise<ReconciliationIssue[]> {
    const tx = this.db.requireTransaction();
    const requests = await tx
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.companyId, companyId));
    const rows = await tx
      .select()
      .from(leaveLedger)
      .where(and(eq(leaveLedger.companyId, companyId), isNotNull(leaveLedger.leaveRequestId)));
    const days = await tx
      .select()
      .from(leaveRequestDays)
      .where(and(eq(leaveRequestDays.companyId, companyId), eq(leaveRequestDays.active, true)));
    const issues: ReconciliationIssue[] = [];
    for (const request of requests) {
      const own = rows.filter((row) => row.leaveRequestId === request.id);
      const issue = (code: string, periodStart: string | null, detail: string) =>
        issues.push({
          code,
          severity: 'error',
          employeeId: request.employeeId,
          leaveTypeId: request.leaveTypeId,
          periodStart,
          detail,
        });
      if (request.status === 'approved') {
        if (own.length === 0) {
          continue; // An untracked type writes no usage.
        }
        const periods = new Set([
          ...own.map((row) => row.periodStart),
          ...days.filter((d) => d.leaveRequestId === request.id).map((d) => d.periodStart),
        ]);
        for (const periodStart of periods) {
          const used = -round2(
            own.filter((row) => row.periodStart === periodStart).reduce((s, r) => s + r.days, 0),
          );
          const counted = round2(
            days
              .filter((d) => d.leaveRequestId === request.id && d.periodStart === periodStart)
              .reduce((s, d) => s + d.amount, 0),
          );
          if (used !== counted) {
            issue(
              'approved_usage_mismatch',
              periodStart,
              `Request ${request.id} uses ${used} days but counts ${counted}.`,
            );
          }
        }
      } else if (request.status === 'cancelled' && request.cancelKind !== 'withdrawn') {
        const sum = round2(own.reduce((s, r) => s + r.days, 0));
        if (sum !== 0) {
          issue(
            'cancelled_not_refunded',
            null,
            `Cancelled request ${request.id} still takes ${-sum} days.`,
          );
        }
      } else if (own.length > 0) {
        issue(
          'unexpected_rows',
          null,
          `Request ${request.id} (${request.status}) has ledger rows.`,
        );
      }
    }
    return issues;
  }
}

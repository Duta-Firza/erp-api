import { earlierDate } from '../../attendance/time/local-time';
import type {
  EmploymentStatus,
  EmploymentType,
  LeaveLedgerRow,
  LeaveYearBasis,
  LedgerReasonCode,
} from '../../db/schema';
import { grantBlocked, type PlannedEntry, round2, scheduledGrants } from '../ledger/ledger-rules';
import {
  addMonths,
  eligibilityDate,
  type LeavePolicy,
  type LeaveYear,
} from '../policies/policy-rules';

/** HR adjustments and fixed bulk grants move at most this many days at once (LEV-08). */
export const MAX_ADJUSTMENT_DAYS = 365;
/** A bulk grant covers at most this many employees (LEV-08, synchronous). */
export const MAX_BULK_GRANT_EMPLOYEES = 1000;

/** The reason codes HR picks for an adjustment (LEV-08). */
export const ADJUSTMENT_REASON_CODES = [
  'correction',
  'extra_grant',
  'payout',
  'other',
  'opening_balance',
] as const satisfies readonly LedgerReasonCode[];
export type AdjustmentReasonCode = (typeof ADJUSTMENT_REASON_CODES)[number];

/** The only reason codes for an ended employment (LEV-08: the payout of unused leave). */
export const ENDED_ADJUSTMENT_REASON_CODES: readonly AdjustmentReasonCode[] = [
  'payout',
  'correction',
];

/** The "Pengajuan" and "Mutasi" views and their exports cover at most 12 months (LEV-08). */
export const MAX_PERIOD_MONTHS = 12;

/** What is wrong with a period of the HR views, if anything. */
export function periodRangeProblem(
  from: string,
  to: string,
): 'DATE_RANGE_INVALID' | 'DATE_RANGE_TOO_LONG' | null {
  if (from > to) {
    return 'DATE_RANGE_INVALID';
  }
  return to >= addMonths(from, MAX_PERIOD_MONTHS) ? 'DATE_RANGE_TOO_LONG' : null;
}

/** Whether a day amount is a whole number of half days. */
export function isHalfStep(value: number): boolean {
  return Number.isInteger(Math.round(value * 1000) / 500);
}

export type AdjustmentProblem =
  | { readonly code: 'LEAVE_PERIOD_CLOSED'; readonly status: 409 }
  | { readonly code: 'LEAVE_PERIOD_INVALID'; readonly status: 422 }
  | { readonly code: 'LEAVE_ADJUSTMENT_REASON_INVALID'; readonly status: 422 };

/**
 * What is wrong with the leave year and reason of an adjustment (LEV-08): an active employment
 * takes the current or the next leave year (an earlier one is closed); an ended one only the leave
 * year of its end date, with `payout` or `correction`.
 */
export function adjustmentProblem(input: {
  readonly period: LeaveYear;
  readonly current: LeaveYear;
  readonly next: LeaveYear;
  /** The leave year of the end date, for an ended employment; null while active. */
  readonly endPeriod: LeaveYear | null;
  readonly reasonCode: AdjustmentReasonCode;
}): AdjustmentProblem | null {
  const { period, endPeriod } = input;
  if (endPeriod !== null) {
    if (!ENDED_ADJUSTMENT_REASON_CODES.includes(input.reasonCode)) {
      return { code: 'LEAVE_ADJUSTMENT_REASON_INVALID', status: 422 };
    }
    if (period.start < endPeriod.start) {
      return { code: 'LEAVE_PERIOD_CLOSED', status: 409 };
    }
    return period.start > endPeriod.start ? { code: 'LEAVE_PERIOD_INVALID', status: 422 } : null;
  }
  if (period.start < input.current.start) {
    return { code: 'LEAVE_PERIOD_CLOSED', status: 409 };
  }
  return period.start > input.next.start ? { code: 'LEAVE_PERIOD_INVALID', status: 422 } : null;
}

/**
 * The date an HR entry takes effect in its leave year: today, moved into the year (its first day
 * for a later year) and never after the employment's end.
 */
export function effectiveDateIn(period: LeaveYear, today: string, endDate: string | null): string {
  const last = endDate === null ? period.end : earlierDate(endDate, period.end);
  const start = earlierDate(period.start, last);
  if (today < start) {
    return start;
  }
  return today > last ? last : today;
}

export const BULK_GRANT_SKIP_REASONS = [
  'not_eligible',
  'already_granted',
  'employment_ended',
  'before_start_date',
] as const;
export type BulkGrantSkipReason = (typeof BULK_GRANT_SKIP_REASONS)[number];

export interface BulkGrantPlanInput {
  readonly mode: 'policy' | 'fixed';
  /** Fixed mode: the days each employee gets. */
  readonly fixedDays: number | null;
  readonly employee: {
    readonly id: string;
    readonly status: EmploymentStatus;
    readonly employmentType: EmploymentType;
    readonly joinDate: string;
    readonly endDate: string | null;
  };
  readonly leaveTypeId: string;
  readonly policy: LeavePolicy;
  readonly basis: LeaveYearBasis;
  /** `leave_settings.leave_start_date`. */
  readonly startDate: string;
  /** The employee's leave year the grant is for. */
  readonly period: LeaveYear;
  /** The employee's ledger rows of the type, any leave year. */
  readonly rows: readonly Pick<
    LeaveLedgerRow,
    'entryType' | 'idempotencyKey' | 'periodStart' | 'periodEnd'
  >[];
}

export type BulkGrantPlan =
  | { readonly kind: 'grant'; readonly days: number; readonly entries: PlannedEntry[] }
  | { readonly kind: 'skip'; readonly reason: BulkGrantSkipReason };

const skip = (reason: BulkGrantSkipReason): BulkGrantPlan => ({ kind: 'skip', reason });

/**
 * What a bulk grant gives one employee (LEV-08 "Beri hak cuti massal"), or why they are skipped:
 * - `employment_ended`: the employment has ended, or ends before the leave year or the grant;
 * - `not_eligible`: the employment type is not eligible, the eligibility date is after the year,
 *   or the policy gives nothing in it;
 * - `before_start_date`: the year, or the policy's grant in it, is before the leave start date;
 * - `already_granted` (policy mode): the tick's grants of the year exist, or a grant of an
 *   overlapping leave year blocks them as it blocks the tick.
 *
 * Policy mode plans exactly the entries the tick would write in the year, with its keys, so the
 * tick never writes them again; fixed mode gives the days.
 */
export function bulkGrantPlan(input: BulkGrantPlanInput): BulkGrantPlan {
  const { employee, policy, period } = input;
  if (
    employee.status !== 'active' ||
    (employee.endDate !== null && employee.endDate < period.start)
  ) {
    return skip('employment_ended');
  }
  if (
    !policy.eligibleEmploymentTypes.includes(employee.employmentType) ||
    eligibilityDate(employee.joinDate, policy.eligibilityMonths) > period.end
  ) {
    return skip('not_eligible');
  }
  if (period.end < input.startDate) {
    return skip('before_start_date');
  }
  if (input.mode === 'fixed') {
    return { kind: 'grant', days: input.fixedDays ?? 0, entries: [] };
  }
  const context = {
    employeeId: employee.id,
    leaveTypeId: input.leaveTypeId,
    policy,
    basis: input.basis,
    joinDate: employee.joinDate,
    endDate: employee.endDate,
    startDate: input.startDate,
  };
  const inYear = (entries: PlannedEntry[]) =>
    entries.filter((entry) => entry.period.start === period.start);
  const unbounded = inYear(
    scheduledGrants(
      { ...context, startDate: '0001-01-01', endDate: null },
      period.start,
      period.end,
    ),
  );
  const first = unbounded[0];
  if (first === undefined) {
    return skip('not_eligible');
  }
  const due = inYear(scheduledGrants(context, period.start, period.end));
  if (due.length === 0) {
    return employee.endDate !== null && employee.endDate < first.effectiveDate
      ? skip('employment_ended')
      : skip('before_start_date');
  }
  const written = new Set(input.rows.map((row) => row.idempotencyKey));
  const entries = due.filter(
    (entry) => !written.has(entry.key) && !grantBlocked(input.rows, entry),
  );
  if (entries.length === 0) {
    return skip('already_granted');
  }
  return {
    kind: 'grant',
    days: round2(entries.reduce((sum, entry) => sum + entry.days, 0)),
    entries,
  };
}

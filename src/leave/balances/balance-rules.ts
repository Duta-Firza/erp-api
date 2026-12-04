import { addDays } from '../../attendance/time/local-time';
import type { LeaveLedgerRow } from '../../db/schema';
import { expiringAmount, type GrantContext, round2, scheduledGrants } from '../ledger/ledger-rules';
import { addYears, eligibilityDate, type LeaveYear } from '../policies/policy-rules';

/** The ledger columns the balance needs. */
export type BalanceLedgerRow = Pick<
  LeaveLedgerRow,
  | 'id'
  | 'periodStart'
  | 'entryType'
  | 'days'
  | 'effectiveDate'
  | 'expiresOn'
  | 'leaveRequestId'
  | 'idempotencyKey'
>;

/** One active counted day of a request of the type (LEV-04). */
export interface BalanceRequestDay {
  readonly leaveRequestId: string;
  readonly periodStart: string;
  readonly date: string;
  readonly amount: number;
}

export interface BalanceInput {
  /** Every row of one employee and type, any leave year. */
  readonly rows: readonly BalanceLedgerRow[];
  /** The leave year shown. */
  readonly period: LeaveYear;
  /** The leave year after it. */
  readonly next: LeaveYear;
  /** The employee's local date. */
  readonly today: string;
  /** The active days of the type's pending requests. */
  readonly pendingDays: readonly BalanceRequestDay[];
  /** The active days of the type's approved requests. */
  readonly approvedDays: readonly BalanceRequestDay[];
  /** `leave_settings.expiry_warning_days`; 0 turns the warning off. */
  readonly expiryWarningDays: number;
  /** The policy and employment, for the eligibility date and the next grant. */
  readonly grants: GrantContext;
}

/**
 * The numbers of one leave year of one type (LEV-06 "The numbers"), all in days and summed from
 * the ledger: `balance = entitled + carriedIn − carriedOut + adjusted − expired − used − scheduled`.
 */
export interface BalanceNumbers {
  readonly period: LeaveYear;
  /** Grants and accruals of the year. */
  readonly entitled: number;
  /** Carried into the year by the close of the previous one: negative for a debt. */
  readonly carriedIn: number;
  /** The last day the carried days can be used; null without carried days or when they never expire. */
  readonly carriedExpiresOn: string | null;
  /** Carried days that would expire within the warning window (FIFO, as `leave.balance.expiring`). */
  readonly expiringDays: number;
  /** Approved leave taken up to today (net of cancellations and recounts). */
  readonly used: number;
  /** Approved leave after today. */
  readonly scheduled: number;
  /** Days of pending requests in the year. */
  readonly pending: number;
  /** HR adjustments, including the opening balance; either sign. */
  readonly adjusted: number;
  /** Days expired in the year. */
  readonly expired: number;
  /** Carried out of the year when it closed (negative when a debt was moved on). */
  readonly carriedOut: number;
  readonly balance: number;
  /** The balance minus the pending days. */
  readonly available: number;
  readonly eligibleFrom: string;
  readonly nextGrant: { readonly date: string; readonly days: number } | null;
  /** Approved leave already in the next leave year. */
  readonly nextPeriodScheduled: number;
}

const isUsage = (row: BalanceLedgerRow) =>
  row.entryType === 'usage' || row.entryType === 'reversal';

const sum = (values: readonly number[]) =>
  round2(values.reduce((total, value) => total + value, 0));

/**
 * Splits a year's net usage into what is taken (dated up to today) and what is scheduled. A
 * request's net usage follows its approved active days, so a leave that started yesterday counts
 * its past days as used and the rest as scheduled. Rows without a request, or a request without
 * active days, fall back to the row's date.
 */
export function splitUsage(
  rows: readonly BalanceLedgerRow[],
  approvedDays: readonly BalanceRequestDay[],
  periodStart: string,
  today: string,
): { used: number; scheduled: number } {
  const groups = new Map<string, { requestId: string | null; net: number; first: string }>();
  for (const row of rows.filter((item) => item.periodStart === periodStart && isUsage(item))) {
    const key = row.leaveRequestId ?? `row:${row.id}`;
    const group = groups.get(key) ?? {
      requestId: row.leaveRequestId,
      net: 0,
      first: row.effectiveDate,
    };
    group.net = round2(group.net - row.days);
    if (row.effectiveDate < group.first) {
      group.first = row.effectiveDate;
    }
    groups.set(key, group);
  }
  let used = 0;
  let scheduled = 0;
  for (const group of groups.values()) {
    if (group.net === 0) {
      continue;
    }
    const days =
      group.requestId === null
        ? []
        : approvedDays.filter(
            (day) => day.leaveRequestId === group.requestId && day.periodStart === periodStart,
          );
    if (days.length === 0 || group.net < 0) {
      if (group.first <= today) {
        used = round2(used + group.net);
      } else {
        scheduled = round2(scheduled + group.net);
      }
      continue;
    }
    const past = sum(days.filter((day) => day.date <= today).map((day) => day.amount));
    const taken = Math.min(group.net, past);
    used = round2(used + taken);
    scheduled = round2(scheduled + group.net - taken);
  }
  return { used, scheduled };
}

/**
 * Carried days of the year that would expire within the warning window: per `expires_on` from today
 * to today + `warningDays`, the carried days minus what the year's approved and pending leave dated
 * up to that day consumes (carried days are used first), as `LeaveExpiryWarnings` computes them.
 */
export function expiringDays(
  rows: readonly BalanceLedgerRow[],
  pendingDays: readonly BalanceRequestDay[],
  periodStart: string,
  today: string,
  warningDays: number,
): number {
  if (warningDays <= 0) {
    return 0;
  }
  const horizon = addDays(today, warningDays);
  const inYear = rows.filter((row) => row.periodStart === periodStart);
  const carried = inYear.filter(
    (row) =>
      row.entryType === 'carry_over' &&
      row.days > 0 &&
      row.expiresOn !== null &&
      row.expiresOn >= today &&
      row.expiresOn <= horizon,
  );
  let total = 0;
  for (const expiresOn of new Set(carried.map((row) => row.expiresOn ?? ''))) {
    const consumed =
      -sum(
        inYear
          .filter((row) => isUsage(row) && row.effectiveDate <= expiresOn)
          .map((row) => row.days),
      ) +
      sum(
        pendingDays
          .filter((day) => day.periodStart === periodStart && day.date <= expiresOn)
          .map((day) => day.amount),
      );
    total = round2(
      total +
        expiringAmount(
          sum(carried.filter((row) => row.expiresOn === expiresOn).map((row) => row.days)),
          consumed,
          0,
        ),
    );
  }
  return total;
}

/** How far ahead the next grant is looked for: a near window first, then the longest milestone. */
const NEAR_GRANT_YEARS = 2;
const FAR_GRANT_YEARS = 21;

/**
 * The next grant, accrual or milestone the policy gives after today (LEV-02, LEV-03), skipping any
 * already written; null when none is due (untracked, ended employment, no entitlement).
 */
export function nextGrant(
  context: GrantContext,
  rows: readonly BalanceLedgerRow[],
  today: string,
): { date: string; days: number } | null {
  const written = new Set(rows.map((row) => row.idempotencyKey));
  for (const years of [NEAR_GRANT_YEARS, FAR_GRANT_YEARS]) {
    const [first] = scheduledGrants(context, addDays(today, 1), addYears(today, years))
      .filter((entry) => !written.has(entry.key))
      .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    if (first !== undefined) {
      return { date: first.effectiveDate, days: first.days };
    }
  }
  return null;
}

/** The numbers of one leave year of one type of one employee (LEV-06). */
export function balanceNumbers(input: BalanceInput): BalanceNumbers {
  const { period, today } = input;
  const inYear = input.rows.filter((row) => row.periodStart === period.start);
  const daysOf = (filter: (row: BalanceLedgerRow) => boolean) =>
    sum(inYear.filter(filter).map((row) => row.days));
  const carryIn = (row: BalanceLedgerRow) =>
    row.entryType === 'carry_over' && row.effectiveDate === period.start;
  const expiries = inYear
    .filter((row) => carryIn(row) && row.days > 0 && row.expiresOn !== null)
    .map((row) => row.expiresOn ?? '')
    .sort();
  const balance = daysOf(() => true);
  const pending = sum(
    input.pendingDays.filter((day) => day.periodStart === period.start).map((day) => day.amount),
  );
  const { used, scheduled } = splitUsage(input.rows, input.approvedDays, period.start, today);
  return {
    period,
    entitled: daysOf((row) => row.entryType === 'grant' || row.entryType === 'accrual'),
    carriedIn: daysOf(carryIn),
    carriedExpiresOn: expiries[0] ?? null,
    expiringDays: expiringDays(
      input.rows,
      input.pendingDays,
      period.start,
      today,
      input.expiryWarningDays,
    ),
    used,
    scheduled,
    pending,
    adjusted: daysOf((row) => row.entryType === 'adjustment'),
    expired: -daysOf((row) => row.entryType === 'expiry') || 0,
    carriedOut: -daysOf((row) => row.entryType === 'carry_over' && !carryIn(row)) || 0,
    balance,
    available: round2(balance - pending),
    eligibleFrom: eligibilityDate(input.grants.joinDate, input.grants.policy.eligibilityMonths),
    nextGrant: nextGrant(input.grants, input.rows, today),
    nextPeriodScheduled:
      -sum(
        input.rows
          .filter((row) => row.periodStart === input.next.start && isUsage(row))
          .map((row) => row.days),
      ) || 0,
  };
}

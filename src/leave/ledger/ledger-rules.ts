import type { LeaveLedgerRow, LeaveYearBasis } from '../../db/schema';
import {
  addMonths,
  addYears,
  anniversary,
  eligibilityDate,
  type LeavePolicy,
  type LeaveYear,
  leaveYearOf,
  monthlyAccrual,
  nextLeaveYear,
  proratedGrant,
} from '../policies/policy-rules';

/** Rounds to hundredths of a day (the ledger's precision). */
export function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** One entry a writer plans, before its row exists. */
export interface PlannedEntry {
  readonly entryType: 'grant' | 'accrual' | 'carry_over' | 'expiry';
  readonly days: number;
  readonly effectiveDate: string;
  readonly period: LeaveYear;
  readonly expiresOn?: string | null;
  readonly key: string;
}

export interface GrantContext {
  readonly employeeId: string;
  readonly leaveTypeId: string;
  readonly policy: LeavePolicy;
  readonly basis: LeaveYearBasis;
  readonly joinDate: string;
  readonly endDate: string | null;
  /** `leave_settings.leave_start_date`: nothing dated earlier is generated. */
  readonly startDate: string;
}

/**
 * The grants, accruals and milestones a policy gives an employment, dated from `from` to `to`
 * (LEV-02, LEV-03): never before the leave start date, the join date or the eligibility date, and
 * never after the employment's end. Each carries the tick's idempotency key.
 */
export function scheduledGrants(context: GrantContext, from: string, to: string): PlannedEntry[] {
  const { policy } = context;
  if (!policy.tracksBalance || policy.entitlementDays === null) {
    return [];
  }
  const entitlement = policy.entitlementDays;
  const eligible = eligibilityDate(context.joinDate, policy.eligibilityMonths);
  const floor = [from, context.startDate, context.joinDate, eligible].sort().at(-1) ?? from;
  const ceiling = context.endDate !== null && context.endDate < to ? context.endDate : to;
  if (floor > ceiling) {
    return [];
  }
  const year = (date: string) => leaveYearOf(date, context.basis, context.joinDate);
  const keep = (date: string) => date >= floor && date <= ceiling;
  const entries: PlannedEntry[] = [];
  const lastYear = Number(ceiling.slice(0, 4));

  if (policy.accrualMethod === 'upfront') {
    const dates: { date: string; days: number }[] = [];
    if (context.basis === 'calendar') {
      dates.push({
        date: eligible,
        days: policy.firstYearProration ? proratedGrant(entitlement, eligible) : entitlement,
      });
      for (let y = Number(eligible.slice(0, 4)) + 1; y <= lastYear; y++) {
        dates.push({ date: `${y}-01-01`, days: entitlement });
      }
    } else {
      let y = Number(context.joinDate.slice(0, 4));
      while (anniversary(context.joinDate, y) < eligible) {
        y += 1;
      }
      for (; y <= lastYear; y++) {
        dates.push({ date: anniversary(context.joinDate, y), days: entitlement });
      }
    }
    for (const item of dates) {
      if (keep(item.date)) {
        const period = year(item.date);
        entries.push({
          entryType: 'grant',
          days: item.days,
          effectiveDate: item.date,
          period,
          key: `grant:${context.employeeId}:${context.leaveTypeId}:${period.start}`,
        });
      }
    }
  } else if (policy.accrualMethod === 'monthly') {
    let period = year(eligible);
    while (period.start <= ceiling) {
      for (let k = 1; k <= 12; k++) {
        const monthStart = addMonths(period.start, k - 1);
        const nextMonth = addMonths(period.start, k);
        if (nextMonth <= eligible) {
          continue;
        }
        const date = [monthStart, eligible].sort()[1] ?? monthStart;
        if (keep(date)) {
          entries.push({
            entryType: 'accrual',
            days: monthlyAccrual(entitlement, k),
            effectiveDate: date,
            period,
            key: `accrual:${context.employeeId}:${context.leaveTypeId}:${date}`,
          });
        }
      }
      period = nextLeaveYear(period, context.basis, context.joinDate);
    }
  } else if (policy.accrualMethod === 'milestone' && policy.milestoneYears !== null) {
    for (let n = 1; n <= 20; n++) {
      const date = addYears(context.joinDate, policy.milestoneYears * n);
      if (date > ceiling) {
        break;
      }
      if (keep(date)) {
        entries.push({
          entryType: 'grant',
          days: entitlement,
          effectiveDate: date,
          period: year(date),
          key: `milestone:${context.employeeId}:${context.leaveTypeId}:${n}`,
        });
      }
    }
  }
  return entries.filter((entry) => entry.days > 0);
}

/**
 * Whether an existing grant blocks a planned one (LEV-03 "No double grants after a join-date
 * change"): a `grant` or `accrual` row with another key whose leave year overlaps the entry's, when
 * that year is shifted (the join date changed), or when both are upfront grants of the same year.
 * The tick and LEV-08's policy-mode bulk grants apply it.
 */
export function grantBlocked(
  rows: readonly Pick<
    LeaveLedgerRow,
    'entryType' | 'idempotencyKey' | 'periodStart' | 'periodEnd'
  >[],
  entry: Pick<PlannedEntry, 'entryType' | 'key' | 'period'>,
): boolean {
  return rows.some(
    (row) =>
      (row.entryType === 'grant' || row.entryType === 'accrual') &&
      row.idempotencyKey !== entry.key &&
      row.periodStart <= entry.period.end &&
      entry.period.start <= row.periodEnd &&
      (row.periodStart !== entry.period.start ||
        (entry.entryType === 'grant' &&
          row.entryType === 'grant' &&
          !entry.key.startsWith('milestone:'))),
  );
}

/**
 * The entries that close a leave year (LEV-03). `remaining` is the year's balance minus its
 * pending days; `alreadyCarried` what earlier closes of the year carried out. A positive remainder
 * carries up to the limit (counting what was already carried) into the next year, with its expiry,
 * and the rest expires; a debt moves in full.
 */
export function closeEntries(input: {
  readonly remaining: number;
  readonly alreadyCarried: number;
  readonly carryOverMaxDays: number | null;
  readonly carryOverExpiryMonths: number | null;
  readonly period: LeaveYear;
  readonly next: LeaveYear;
  readonly keyPrefix: string;
}): PlannedEntry[] {
  const remaining = round2(input.remaining);
  if (remaining === 0) {
    return [];
  }
  const out = `${input.keyPrefix}:out`;
  const into = `${input.keyPrefix}:in`;
  if (remaining < 0) {
    return [
      {
        entryType: 'carry_over',
        days: -remaining,
        effectiveDate: input.period.end,
        period: input.period,
        key: out,
      },
      {
        entryType: 'carry_over',
        days: remaining,
        effectiveDate: input.next.start,
        period: input.next,
        key: into,
      },
    ];
  }
  const room =
    input.carryOverMaxDays === null
      ? remaining
      : Math.max(0, round2(input.carryOverMaxDays - input.alreadyCarried));
  const carry = round2(Math.min(remaining, room));
  const entries: PlannedEntry[] = [];
  if (carry > 0) {
    entries.push(
      {
        entryType: 'carry_over',
        days: -carry,
        effectiveDate: input.period.end,
        period: input.period,
        key: out,
      },
      {
        entryType: 'carry_over',
        days: carry,
        effectiveDate: input.next.start,
        period: input.next,
        expiresOn:
          input.carryOverExpiryMonths === null
            ? null
            : addDaysTo(addMonths(input.next.start, input.carryOverExpiryMonths), -1),
        key: into,
      },
    );
  }
  const expired = round2(remaining - carry);
  if (expired > 0) {
    entries.push({
      entryType: 'expiry',
      days: -expired,
      effectiveDate: input.period.end,
      period: input.period,
      key: `${input.keyPrefix}:expiry`,
    });
  }
  return entries;
}

/** Carried days still unused after `expires_on` (FIFO: carried days are used first). */
export function expiringAmount(carried: number, consumed: number, alreadyExpired: number): number {
  return Math.max(0, round2(carried - consumed - alreadyExpired));
}

function addDaysTo(date: string, count: number): string {
  const [y = 1970, m = 1, d = 1] = date.split('-').map(Number);
  const value = new Date(Date.UTC(y, m - 1, d + count));
  return value.toISOString().slice(0, 10);
}

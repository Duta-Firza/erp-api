import { describe, expect, it } from 'vitest';
import type { GrantContext } from '../ledger/ledger-rules';
import { DEFAULT_POLICY } from '../policies/policy-rules';
import {
  type BalanceInput,
  type BalanceLedgerRow,
  type BalanceRequestDay,
  balanceNumbers,
  expiringDays,
  nextGrant,
  splitUsage,
} from './balance-rules';

const Y2026 = { start: '2026-01-01', end: '2026-12-31' };
const Y2027 = { start: '2027-01-01', end: '2027-12-31' };

let seq = 0;
function row(values: Partial<BalanceLedgerRow>): BalanceLedgerRow {
  seq += 1;
  return {
    id: `row-${seq}`,
    periodStart: Y2026.start,
    entryType: 'adjustment',
    days: 1,
    effectiveDate: '2026-01-01',
    expiresOn: null,
    leaveRequestId: null,
    idempotencyKey: `key-${seq}`,
    ...values,
  };
}

const day = (leaveRequestId: string, date: string, amount = 1): BalanceRequestDay => ({
  leaveRequestId,
  periodStart: `${date.slice(0, 4)}-01-01`,
  date,
  amount,
});

const annual: GrantContext = {
  employeeId: 'e1',
  leaveTypeId: 't1',
  policy: {
    ...DEFAULT_POLICY,
    tracksBalance: true,
    accrualMethod: 'upfront',
    entitlementDays: 12,
    eligibilityMonths: 12,
    carryOverMaxDays: 6,
    carryOverExpiryMonths: 6,
  },
  basis: 'calendar',
  joinDate: '2024-01-08',
  endDate: null,
  startDate: '2024-01-01',
};

function input(values: Partial<BalanceInput>): BalanceInput {
  return {
    rows: [],
    period: Y2026,
    next: Y2027,
    today: '2026-06-10',
    pendingDays: [],
    approvedDays: [],
    expiryWarningDays: 30,
    grants: annual,
    ...values,
  };
}

describe('the balance numbers (LEV-06)', () => {
  // Dewi: 12 granted, 3 carried until 30 June, an opening adjustment, a leave taken (2 days), one
  // in progress (2 of 3 days taken), one next month (2 days), 2 pending days, and next year's leave.
  const rows = [
    row({ entryType: 'grant', days: 12 }),
    row({ entryType: 'carry_over', days: 3, expiresOn: '2026-06-30' }),
    row({ entryType: 'adjustment', days: 1.5, effectiveDate: '2026-02-01' }),
    row({ entryType: 'usage', days: -2, effectiveDate: '2026-03-02', leaveRequestId: 'r1' }),
    row({ entryType: 'usage', days: -3, effectiveDate: '2026-06-09', leaveRequestId: 'r2' }),
    row({ entryType: 'usage', days: -2, effectiveDate: '2026-07-06', leaveRequestId: 'r3' }),
    row({ entryType: 'usage', days: -1, effectiveDate: '2026-04-06', leaveRequestId: 'r4' }),
    row({ entryType: 'reversal', days: 1, effectiveDate: '2026-04-06', leaveRequestId: 'r4' }),
    row({
      periodStart: Y2027.start,
      entryType: 'usage',
      days: -3,
      effectiveDate: '2027-01-04',
      leaveRequestId: 'r5',
    }),
  ];
  const approvedDays = [
    day('r1', '2026-03-02'),
    day('r1', '2026-03-03'),
    day('r2', '2026-06-09'),
    day('r2', '2026-06-10'),
    day('r2', '2026-06-11'),
    day('r3', '2026-07-06'),
    day('r3', '2026-07-07'),
    day('r5', '2027-01-04'),
    day('r5', '2027-01-05'),
    day('r5', '2027-01-06'),
  ];
  const pendingDays = [day('p1', '2026-06-22'), day('p1', '2026-07-20')];

  it('sums the ledger into the card numbers', () => {
    const numbers = balanceNumbers(input({ rows, approvedDays, pendingDays }));
    expect(numbers).toEqual({
      period: Y2026,
      entitled: 12,
      carriedIn: 3,
      carriedExpiresOn: '2026-06-30',
      // Consumed by 30 June: 2 + 3 approved and 1 pending day, more than the 3 carried.
      expiringDays: 0,
      used: 4,
      scheduled: 3,
      pending: 2,
      adjusted: 1.5,
      expired: 0,
      carriedOut: 0,
      balance: 9.5,
      available: 7.5,
      eligibleFrom: '2025-01-08',
      nextGrant: { date: '2027-01-01', days: 12 },
      nextPeriodScheduled: 3,
    });
    expect(
      numbers.entitled +
        numbers.carriedIn -
        numbers.carriedOut +
        numbers.adjusted -
        numbers.expired -
        numbers.used -
        numbers.scheduled,
    ).toBe(numbers.balance);
  });

  it('closes a year: carried out, expired and a zero balance', () => {
    const closed = [
      row({ entryType: 'grant', days: 12 }),
      row({ entryType: 'usage', days: -4, effectiveDate: '2026-05-04', leaveRequestId: 'r1' }),
      row({ entryType: 'carry_over', days: -6, effectiveDate: '2026-12-31' }),
      row({ entryType: 'expiry', days: -2, effectiveDate: '2026-12-31' }),
    ];
    expect(balanceNumbers(input({ rows: closed, today: '2027-02-01' }))).toMatchObject({
      entitled: 12,
      carriedIn: 0,
      used: 4,
      scheduled: 0,
      expired: 2,
      carriedOut: 6,
      balance: 0,
      available: 0,
    });
  });

  it('carries a debt in as a negative carry-in', () => {
    const debt = [
      row({
        periodStart: Y2027.start,
        entryType: 'carry_over',
        days: -2,
        effectiveDate: '2027-01-01',
      }),
      row({ periodStart: Y2027.start, entryType: 'grant', days: 12, effectiveDate: '2027-01-01' }),
    ];
    expect(
      balanceNumbers(
        input({
          rows: debt,
          period: Y2027,
          next: { start: '2028-01-01', end: '2028-12-31' },
          today: '2027-01-10',
        }),
      ),
    ).toMatchObject({ carriedIn: -2, carriedExpiresOn: null, entitled: 12, balance: 10 });
  });

  it('shows the eligibility date and the first prorated grant before it', () => {
    const newcomer = { ...annual, joinDate: '2026-04-01' };
    expect(balanceNumbers(input({ grants: newcomer, today: '2026-06-10' }))).toMatchObject({
      balance: 0,
      eligibleFrom: '2027-04-01',
      nextGrant: { date: '2027-04-01', days: 9.5 },
    });
  });
});

describe('splitting usage into used and scheduled', () => {
  it('follows the approved days, and falls back to the row date', () => {
    const rows = [
      row({ entryType: 'usage', days: -3, effectiveDate: '2026-06-09', leaveRequestId: 'r1' }),
      row({ entryType: 'usage', days: -1, effectiveDate: '2026-06-01' }),
      row({ entryType: 'usage', days: -2, effectiveDate: '2026-06-15', leaveRequestId: 'gone' }),
      row({ entryType: 'usage', days: -1, effectiveDate: '2026-06-09', leaveRequestId: 'half' }),
      row({ entryType: 'reversal', days: 1, effectiveDate: '2026-06-09', leaveRequestId: 'half' }),
    ];
    const days = [day('r1', '2026-06-09'), day('r1', '2026-06-10', 0.5), day('r1', '2026-06-11')];
    expect(splitUsage(rows, days, Y2026.start, '2026-06-10')).toEqual({
      used: 2.5,
      scheduled: 3.5,
    });
    expect(splitUsage(rows, days, Y2026.start, '2026-06-08')).toEqual({ used: 1, scheduled: 5 });
    expect(splitUsage(rows, days, Y2027.start, '2026-06-08')).toEqual({ used: 0, scheduled: 0 });
  });
});

describe('expiring carried days', () => {
  const carried = row({ entryType: 'carry_over', days: 6, expiresOn: '2026-06-30' });
  const usage = row({
    entryType: 'usage',
    days: -2,
    effectiveDate: '2026-05-04',
    leaveRequestId: 'r1',
  });
  const late = row({
    entryType: 'usage',
    days: -3,
    effectiveDate: '2026-07-06',
    leaveRequestId: 'r2',
  });

  it('counts approved and pending days up to the expiry first', () => {
    const pending = [day('p1', '2026-06-15'), day('p2', '2026-07-01')];
    expect(expiringDays([carried, usage, late], pending, Y2026.start, '2026-06-10', 30)).toBe(3);
  });

  it('only warns inside the window, and never with the warning off', () => {
    expect(expiringDays([carried, usage], [], Y2026.start, '2026-05-01', 30)).toBe(0);
    expect(expiringDays([carried, usage], [], Y2026.start, '2026-05-31', 30)).toBe(4);
    expect(expiringDays([carried, usage], [], Y2026.start, '2026-06-10', 0)).toBe(0);
    expect(expiringDays([carried, usage], [], Y2026.start, '2026-07-01', 30)).toBe(0);
  });
});

describe('the next grant', () => {
  it('finds the next upfront grant, skipping one already written', () => {
    expect(nextGrant(annual, [], '2026-06-10')).toEqual({ date: '2027-01-01', days: 12 });
    const written = row({ idempotencyKey: 'grant:e1:t1:2027-01-01' });
    expect(nextGrant(annual, [written], '2026-06-10')).toEqual({ date: '2028-01-01', days: 12 });
  });

  it('finds the next accrual and a milestone years away', () => {
    const monthly = { ...annual, policy: { ...annual.policy, accrualMethod: 'monthly' as const } };
    expect(nextGrant(monthly, [], '2026-06-10')).toEqual({ date: '2026-07-01', days: 1 });
    const milestone = {
      ...annual,
      policy: {
        ...annual.policy,
        accrualMethod: 'milestone' as const,
        milestoneYears: 6,
        entitlementDays: 30,
        eligibilityMonths: 0,
      },
    };
    expect(nextGrant(milestone, [], '2026-06-10')).toEqual({ date: '2030-01-08', days: 30 });
  });

  it('gives nothing after the employment ends or without an entitlement', () => {
    expect(nextGrant({ ...annual, endDate: '2026-11-30' }, [], '2026-06-10')).toBeNull();
    expect(
      nextGrant(
        { ...annual, policy: { ...annual.policy, tracksBalance: false } },
        [],
        '2026-06-10',
      ),
    ).toBeNull();
  });
});

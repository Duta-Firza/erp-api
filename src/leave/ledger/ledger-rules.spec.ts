import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type LeavePolicy } from '../policies/policy-rules';
import {
  closeEntries,
  expiringAmount,
  type GrantContext,
  round2,
  scheduledGrants,
} from './ledger-rules';

const P = { start: '2026-01-01', end: '2026-12-31' };
const N = { start: '2027-01-01', end: '2027-12-31' };
const close = (
  remaining: number,
  alreadyCarried = 0,
  limit: number | null = 6,
  months: number | null = 6,
) =>
  closeEntries({
    remaining,
    alreadyCarried,
    carryOverMaxDays: limit,
    carryOverExpiryMonths: months,
    period: P,
    next: N,
    keyPrefix: 'close:e:t:2026-01-01:1',
  }).map((entry) => [entry.entryType, entry.days, entry.period.start, entry.expiresOn ?? null]);

describe('closing a leave year (LEV-03)', () => {
  it('carries up to the limit and expires the rest', () => {
    expect(close(8)).toEqual([
      ['carry_over', -6, '2026-01-01', null],
      ['carry_over', 6, '2027-01-01', '2027-06-30'],
      ['expiry', -2, '2026-01-01', null],
    ]);
  });

  it('carries everything without a limit, and never expires without an expiry', () => {
    expect(close(40, 0, null, null)).toEqual([
      ['carry_over', -40, '2026-01-01', null],
      ['carry_over', 40, '2027-01-01', null],
    ]);
  });

  it('expires everything without carry-over', () => {
    expect(close(3, 0, 0)).toEqual([['expiry', -3, '2026-01-01', null]]);
  });

  it('moves a debt in full', () => {
    expect(close(-2)).toEqual([
      ['carry_over', 2, '2026-01-01', null],
      ['carry_over', -2, '2027-01-01', null],
    ]);
  });

  it('re-closes with only the room left after an earlier carry', () => {
    expect(close(3, 6)).toEqual([['expiry', -3, '2026-01-01', null]]);
    expect(close(3, 4)).toEqual([
      ['carry_over', -2, '2026-01-01', null],
      ['carry_over', 2, '2027-01-01', '2027-06-30'],
      ['expiry', -1, '2026-01-01', null],
    ]);
    expect(close(0)).toEqual([]);
  });

  it('always leaves the closed year at zero (random amounts)', () => {
    for (let index = 0; index < 200; index++) {
      const remaining = round2((Math.random() - 0.3) * 30);
      const carried = round2(Math.random() * 8);
      const entries = closeEntries({
        remaining,
        alreadyCarried: carried,
        carryOverMaxDays: Math.random() < 0.3 ? null : 6,
        carryOverExpiryMonths: 6,
        period: P,
        next: N,
        keyPrefix: 'k',
      });
      const inP = entries
        .filter((entry) => entry.period.start === P.start)
        .reduce((s, e) => s + e.days, 0);
      const inN = entries
        .filter((entry) => entry.period.start === N.start)
        .reduce((s, e) => s + e.days, 0);
      expect(Math.abs(round2(remaining + inP))).toBe(0);
      expect(round2(inN)).toBe(
        round2(
          -inP + entries.filter((e) => e.entryType === 'expiry').reduce((s, e) => s + e.days, 0),
        ),
      );
    }
  });
});

describe('expiring carried days (FIFO)', () => {
  it('expires what was not used by the expiry date', () => {
    expect(expiringAmount(6, 2, 0)).toBe(4);
    expect(expiringAmount(6, 8, 0)).toBe(0);
    expect(expiringAmount(6, 2, 4)).toBe(0);
  });
});

describe('scheduled grants (LEV-02, LEV-03)', () => {
  const annual: LeavePolicy = {
    ...DEFAULT_POLICY,
    tracksBalance: true,
    accrualMethod: 'upfront',
    entitlementDays: 12,
    eligibilityMonths: 12,
  };
  const context = (overrides: Partial<GrantContext>): GrantContext => ({
    employeeId: 'e',
    leaveTypeId: 't',
    policy: annual,
    basis: 'calendar',
    joinDate: '2026-04-01',
    endDate: null,
    startDate: '2020-01-01',
    ...overrides,
  });
  const dates = (input: Partial<GrantContext>, from: string, to: string) =>
    scheduledGrants(context(input), from, to).map((entry) => [
      entry.effectiveDate,
      entry.days,
      entry.period.start,
      entry.key,
    ]);

  it('prorates the first calendar grant, then grants each 1 January', () => {
    expect(dates({}, '2020-01-01', '2028-06-30')).toEqual([
      ['2027-04-01', 9.5, '2027-01-01', 'grant:e:t:2027-01-01'],
      ['2028-01-01', 12, '2028-01-01', 'grant:e:t:2028-01-01'],
    ]);
  });

  it('grants the full entitlement on each anniversary with the anniversary basis', () => {
    expect(dates({ basis: 'anniversary' }, '2020-01-01', '2028-06-30')).toEqual([
      ['2027-04-01', 12, '2027-04-01', 'grant:e:t:2027-04-01'],
      ['2028-04-01', 12, '2028-04-01', 'grant:e:t:2028-04-01'],
    ]);
  });

  it('respects the start date and the employment end', () => {
    expect(
      dates({ joinDate: '2020-01-06', startDate: '2026-12-03' }, '2026-12-03', '2028-12-31').map(
        (d) => d[0],
      ),
    ).toEqual(['2027-01-01', '2028-01-01']);
    expect(dates({ endDate: '2027-12-31' }, '2020-01-01', '2028-12-31').map((d) => d[0])).toEqual([
      '2027-04-01',
    ]);
  });

  it('accrues monthly from the eligibility month, credited on the eligibility date', () => {
    const monthly = { ...annual, accrualMethod: 'monthly' as const, eligibilityMonths: 0 };
    const entries = scheduledGrants(
      context({ policy: monthly, joinDate: '2026-03-15' }),
      '2020-01-01',
      '2026-12-31',
    );
    expect(entries[0]).toMatchObject({
      effectiveDate: '2026-03-15',
      days: 1,
      entryType: 'accrual',
    });
    expect(entries).toHaveLength(10);
    expect(round2(entries.reduce((sum, entry) => sum + entry.days, 0))).toBe(10);
  });

  it('grants milestones every N years', () => {
    const longRest = {
      ...annual,
      accrualMethod: 'milestone' as const,
      entitlementDays: 30,
      milestoneYears: 5,
      eligibilityMonths: 0,
    };
    expect(dates({ policy: longRest, joinDate: '2015-02-02' }, '2020-01-01', '2026-12-31')).toEqual(
      [
        ['2020-02-02', 30, '2020-01-01', 'milestone:e:t:1'],
        ['2025-02-02', 30, '2025-01-01', 'milestone:e:t:2'],
      ],
    );
  });
});

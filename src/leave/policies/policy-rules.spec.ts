import { describe, expect, it } from 'vitest';
import { LEAVE_TYPE_TEMPLATES } from '../types/leave-type-templates';
import {
  DEFAULT_POLICY,
  eligibilityDate,
  type LeavePolicy,
  leaveYearOf,
  milestoneDates,
  monthlyAccrual,
  nextLeaveYear,
  policyErrors,
  proratedGrant,
  roundUpToHalf,
} from './policy-rules';

const policy = (overrides: Partial<LeavePolicy>): LeavePolicy => ({
  ...DEFAULT_POLICY,
  ...overrides,
});

describe('the leave type templates (LEV-01)', () => {
  it.each(LEAVE_TYPE_TEMPLATES.map((template) => [template.code, template]))(
    '%s passes the policy validation and has a description and legal basis',
    (_code, template) => {
      expect(policyErrors(template.policy)).toEqual([]);
      expect(template.description.length).toBeGreaterThan(10);
      expect(template.description.length).toBeLessThanOrEqual(500);
      expect(template.legalBasis.length).toBeGreaterThan(5);
      expect(template.code).toMatch(/^[A-Z0-9_]{1,30}$/);
    },
  );

  it('has one template per code, with the statutory set', () => {
    expect(new Set(LEAVE_TYPE_TEMPLATES.map((t) => t.code)).size).toBe(17);
    expect(LEAVE_TYPE_TEMPLATES.find((t) => t.code === 'ANNUAL')?.policy).toMatchObject({
      tracksBalance: true,
      accrualMethod: 'upfront',
      entitlementDays: 12,
      eligibilityMonths: 12,
      carryOverMaxDays: 6,
      carryOverExpiryMonths: 6,
      minNoticeDays: 3,
      eligibleEmploymentTypes: ['permanent', 'contract', 'probation'],
    });
    expect(LEAVE_TYPE_TEMPLATES.find((t) => t.code === 'LONG_REST')?.policy).toMatchObject({
      accrualMethod: 'milestone',
      milestoneYears: 5,
      entitlementDays: 30,
      carryOverMaxDays: null,
    });
  });
});

describe('policy validation (LEV-02)', () => {
  it.each([
    ['entitlement_required', { tracksBalance: true, accrualMethod: 'upfront' as const }],
    ['balance_required', { accrualMethod: 'upfront' as const, entitlementDays: 12 }],
    ['balance_required', { carryOverMaxDays: 3 }],
    ['balance_required', { negativeLimitDays: 2 }],
    [
      'milestone_required',
      { tracksBalance: true, accrualMethod: 'milestone' as const, entitlementDays: 30 },
    ],
    ['period_limit_incomplete', { periodLimitDays: 2 }],
    ['period_limit_incomplete', { periodLimitUnit: 'month' as const }],
    ['notice_and_backdate', { minNoticeDays: 3, maxBackdateDays: 3 }],
    [
      'attachment_threshold_mode',
      { attachmentMode: 'required' as const, attachmentRequiredFromDays: 2 },
    ],
  ])('flags %s', (code, overrides) => {
    expect(policyErrors(policy(overrides)).map((error) => error.code)).toContain(code);
  });

  it('accepts the defaults', () => {
    expect(policyErrors(DEFAULT_POLICY)).toEqual([]);
  });
});

describe('leave years and grants (LEV-02)', () => {
  it('finds the leave year for both bases, including 29 February', () => {
    expect(leaveYearOf('2026-07-01', 'calendar', '2020-03-15')).toEqual({
      start: '2026-01-01',
      end: '2026-12-31',
    });
    expect(leaveYearOf('2026-07-01', 'anniversary', '2020-03-15')).toEqual({
      start: '2026-03-15',
      end: '2027-03-14',
    });
    expect(leaveYearOf('2026-03-14', 'anniversary', '2020-03-15')).toEqual({
      start: '2025-03-15',
      end: '2026-03-14',
    });
    expect(leaveYearOf('2027-03-01', 'anniversary', '2024-02-29')).toEqual({
      start: '2027-02-28',
      end: '2028-02-28',
    });
    expect(
      nextLeaveYear({ start: '2027-02-28', end: '2028-02-28' }, 'anniversary', '2024-02-29'),
    ).toEqual({
      start: '2028-02-29',
      end: '2029-02-27',
    });
  });

  it('clamps the eligibility date to the month’s last day', () => {
    expect(eligibilityDate('2026-08-31', 6)).toBe('2027-02-28');
    expect(eligibilityDate('2027-08-31', 6)).toBe('2028-02-29');
    expect(eligibilityDate('2026-04-01', 12)).toBe('2027-04-01');
  });

  it('prorates the first grant up to the half day', () => {
    expect(proratedGrant(12, '2027-04-01')).toBe(9.5);
    expect(proratedGrant(12, '2026-01-01')).toBe(12);
    expect(roundUpToHalf(9.04)).toBe(9.5);
    expect(roundUpToHalf(9.5)).toBe(9.5);
  });

  it.each([12, 14, 15])('accrues %s days over twelve months exactly', (entitlement) => {
    const credits = Array.from({ length: 12 }, (_, index) =>
      monthlyAccrual(entitlement, index + 1),
    );
    expect(Math.round(credits.reduce((sum, value) => sum + value, 0) * 100) / 100).toBe(
      entitlement,
    );
    expect(credits.every((value) => value > 0)).toBe(true);
  });

  it('grants milestones every N years of service', () => {
    expect(milestoneDates('2020-02-29', 5, 3)).toEqual(['2025-02-28', '2030-02-28', '2035-02-28']);
  });
});

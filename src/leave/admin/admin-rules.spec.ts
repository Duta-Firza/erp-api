import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type LeavePolicy } from '../policies/policy-rules';
import {
  adjustmentProblem,
  type BulkGrantPlanInput,
  bulkGrantPlan,
  effectiveDateIn,
  isHalfStep,
  periodRangeProblem,
} from './admin-rules';

const y2026 = { start: '2026-01-01', end: '2026-12-31' };
const y2027 = { start: '2027-01-01', end: '2027-12-31' };
const y2025 = { start: '2025-01-01', end: '2025-12-31' };

describe('isHalfStep', () => {
  it.each([
    [1, true],
    [0.5, true],
    [-2.5, true],
    [0.25, false],
    [1.3, false],
  ])('%s → %s', (value, expected) => {
    expect(isHalfStep(value)).toBe(expected);
  });
});

describe('periodRangeProblem (LEV-08 views)', () => {
  it('takes up to 12 months', () => {
    expect(periodRangeProblem('2026-01-01', '2026-12-31')).toBeNull();
    expect(periodRangeProblem('2026-01-01', '2027-01-01')).toBe('DATE_RANGE_TOO_LONG');
    expect(periodRangeProblem('2026-02-01', '2026-01-31')).toBe('DATE_RANGE_INVALID');
  });
});

describe('adjustmentProblem (LEV-08 "Sesuaikan saldo")', () => {
  const active = { current: y2026, next: y2027, endPeriod: null };

  it('takes the current or next leave year of an active employment', () => {
    expect(adjustmentProblem({ ...active, period: y2026, reasonCode: 'correction' })).toBeNull();
    expect(adjustmentProblem({ ...active, period: y2027, reasonCode: 'extra_grant' })).toBeNull();
    expect(adjustmentProblem({ ...active, period: y2025, reasonCode: 'correction' })).toEqual({
      code: 'LEAVE_PERIOD_CLOSED',
      status: 409,
    });
    expect(
      adjustmentProblem({
        ...active,
        period: { start: '2028-01-01', end: '2028-12-31' },
        reasonCode: 'other',
      }),
    ).toEqual({ code: 'LEAVE_PERIOD_INVALID', status: 422 });
  });

  it('takes only the year of the end date, with payout or correction, once ended', () => {
    const ended = { current: y2026, next: y2027, endPeriod: y2025 };
    expect(adjustmentProblem({ ...ended, period: y2025, reasonCode: 'payout' })).toBeNull();
    expect(adjustmentProblem({ ...ended, period: y2025, reasonCode: 'correction' })).toBeNull();
    expect(adjustmentProblem({ ...ended, period: y2025, reasonCode: 'extra_grant' })).toEqual({
      code: 'LEAVE_ADJUSTMENT_REASON_INVALID',
      status: 422,
    });
    expect(adjustmentProblem({ ...ended, period: y2026, reasonCode: 'payout' })).toEqual({
      code: 'LEAVE_PERIOD_INVALID',
      status: 422,
    });
    expect(
      adjustmentProblem({
        ...ended,
        period: { start: '2024-01-01', end: '2024-12-31' },
        reasonCode: 'payout',
      }),
    ).toEqual({ code: 'LEAVE_PERIOD_CLOSED', status: 409 });
  });
});

describe('effectiveDateIn', () => {
  it('dates today, moved into the year and never after the end of employment', () => {
    expect(effectiveDateIn(y2026, '2026-12-04', null)).toBe('2026-12-04');
    expect(effectiveDateIn(y2027, '2026-12-04', null)).toBe('2027-01-01');
    expect(effectiveDateIn(y2025, '2026-12-04', '2025-08-31')).toBe('2025-08-31');
  });
});

const annual: LeavePolicy = {
  ...DEFAULT_POLICY,
  tracksBalance: true,
  accrualMethod: 'upfront',
  entitlementDays: 12,
  eligibilityMonths: 12,
  eligibleEmploymentTypes: ['permanent', 'contract', 'probation'],
};

function input(overrides: Partial<BulkGrantPlanInput> = {}): BulkGrantPlanInput {
  return {
    mode: 'policy',
    fixedDays: null,
    employee: {
      id: 'e1',
      status: 'active',
      employmentType: 'permanent',
      joinDate: '2024-01-08',
      endDate: null,
    },
    leaveTypeId: 't1',
    policy: annual,
    basis: 'calendar',
    startDate: '2026-06-01',
    period: y2027,
    rows: [],
    ...overrides,
  };
}

describe('bulkGrantPlan (LEV-08 "Beri hak cuti massal")', () => {
  it('plans the tick’s own grant in policy mode', () => {
    expect(bulkGrantPlan(input())).toEqual({
      kind: 'grant',
      days: 12,
      entries: [
        {
          entryType: 'grant',
          days: 12,
          effectiveDate: '2027-01-01',
          period: y2027,
          key: 'grant:e1:t1:2027-01-01',
        },
      ],
    });
  });

  it('prorates the first grant as the tick would', () => {
    const plan = bulkGrantPlan(
      input({
        employee: {
          id: 'e1',
          status: 'active',
          employmentType: 'permanent',
          joinDate: '2026-07-01',
          endDate: null,
        },
      }),
    );
    expect(plan).toMatchObject({
      kind: 'grant',
      days: 6.5,
      entries: [{ effectiveDate: '2027-07-01' }],
    });
  });

  it('gives the fixed days in fixed mode', () => {
    expect(bulkGrantPlan(input({ mode: 'fixed', fixedDays: 2, period: y2026 }))).toEqual({
      kind: 'grant',
      days: 2,
      entries: [],
    });
  });

  it.each([
    [
      'employment_ended',
      input({
        employee: {
          id: 'e1',
          status: 'ended',
          employmentType: 'permanent',
          joinDate: '2024-01-08',
          endDate: '2026-10-31',
        },
      }),
    ],
    [
      'not_eligible',
      input({
        employee: {
          id: 'e1',
          status: 'active',
          employmentType: 'intern',
          joinDate: '2024-01-08',
          endDate: null,
        },
      }),
    ],
    [
      'not_eligible',
      input({
        employee: {
          id: 'e1',
          status: 'active',
          employmentType: 'permanent',
          joinDate: '2027-03-01',
          endDate: null,
        },
      }),
    ],
    ['before_start_date', input({ period: y2026 })],
    ['before_start_date', input({ mode: 'fixed', fixedDays: 1, period: y2025 })],
    [
      'already_granted',
      input({
        rows: [
          {
            entryType: 'grant',
            idempotencyKey: 'grant:e1:t1:2027-01-01',
            periodStart: '2027-01-01',
            periodEnd: '2027-12-31',
          },
        ],
      }),
    ],
    [
      'already_granted',
      input({
        rows: [
          {
            entryType: 'grant',
            idempotencyKey: 'grant:e1:t1:2026-12-15',
            periodStart: '2026-12-15',
            periodEnd: '2027-12-14',
          },
        ],
      }),
    ],
    [
      'employment_ended',
      input({
        employee: {
          id: 'e1',
          status: 'active',
          employmentType: 'contract',
          joinDate: '2024-01-08',
          endDate: '2026-12-31',
        },
      }),
    ],
  ])('skips with %s', (reason, value) => {
    expect(bulkGrantPlan(value)).toEqual({ kind: 'skip', reason });
  });
});

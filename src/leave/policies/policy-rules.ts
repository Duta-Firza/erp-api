import type {
  AccrualMethod,
  AttachmentMode,
  EligibleGender,
  EmploymentType,
  LeaveCounting,
  LeaveYearBasis,
  PeriodLimitUnit,
} from '../../db/schema';

/** Every rule of a leave type (LEV-02). Amounts are days. */
export type LeavePolicy = {
  readonly counting: LeaveCounting;
  readonly tracksBalance: boolean;
  readonly accrualMethod: AccrualMethod;
  readonly entitlementDays: number | null;
  readonly eligibilityMonths: number;
  readonly milestoneYears: number | null;
  readonly firstYearProration: boolean;
  /** Null: no limit. */
  readonly carryOverMaxDays: number | null;
  /** Null: never. */
  readonly carryOverExpiryMonths: number | null;
  readonly negativeLimitDays: number;
  readonly allowHalfDay: boolean;
  readonly minNoticeDays: number;
  readonly maxBackdateDays: number;
  readonly maxDaysPerRequest: number | null;
  readonly periodLimitDays: number | null;
  readonly periodLimitUnit: PeriodLimitUnit | null;
  readonly attachmentMode: AttachmentMode;
  readonly attachmentRequiredFromDays: number | null;
  readonly eligibleEmploymentTypes: EmploymentType[];
  readonly eligibleGender: EligibleGender;
  readonly selfService: boolean;
};

export const ALL_EMPLOYMENT_TYPES: EmploymentType[] = [
  'permanent',
  'contract',
  'probation',
  'intern',
  'freelance',
];

/** The LEV-02 defaults, for custom types and every field a request leaves out. */
export const DEFAULT_POLICY: LeavePolicy = {
  counting: 'working_days',
  tracksBalance: false,
  accrualMethod: 'none',
  entitlementDays: null,
  eligibilityMonths: 0,
  milestoneYears: null,
  firstYearProration: true,
  carryOverMaxDays: 0,
  carryOverExpiryMonths: null,
  negativeLimitDays: 0,
  allowHalfDay: false,
  minNoticeDays: 0,
  maxBackdateDays: 0,
  maxDaysPerRequest: null,
  periodLimitDays: null,
  periodLimitUnit: null,
  attachmentMode: 'optional',
  attachmentRequiredFromDays: null,
  eligibleEmploymentTypes: ALL_EMPLOYMENT_TYPES,
  eligibleGender: 'any',
  selfService: true,
};

export interface PolicyError {
  readonly path: string;
  readonly code:
    | 'entitlement_required'
    | 'balance_required'
    | 'milestone_required'
    | 'period_limit_incomplete'
    | 'notice_and_backdate'
    | 'attachment_threshold_mode';
  readonly message: string;
}

/** The consistency rules of a policy (LEV-02), one error per field. Ranges are checked by zod. */
export function policyErrors(policy: LeavePolicy): PolicyError[] {
  const errors: PolicyError[] = [];
  if (policy.accrualMethod !== 'none' && policy.entitlementDays === null) {
    errors.push({
      path: 'entitlementDays',
      code: 'entitlement_required',
      message: 'An accrual method needs the days.',
    });
  }
  if (!policy.tracksBalance) {
    if (policy.accrualMethod !== 'none') {
      errors.push({ path: 'accrualMethod', code: 'balance_required', message: 'Needs a balance.' });
    }
    if (policy.carryOverMaxDays !== 0) {
      errors.push({
        path: 'carryOverMaxDays',
        code: 'balance_required',
        message: 'Needs a balance.',
      });
    }
    if (policy.negativeLimitDays !== 0) {
      errors.push({
        path: 'negativeLimitDays',
        code: 'balance_required',
        message: 'Needs a balance.',
      });
    }
  }
  if (policy.accrualMethod === 'milestone' && policy.milestoneYears === null) {
    errors.push({
      path: 'milestoneYears',
      code: 'milestone_required',
      message: 'A milestone grant needs the years.',
    });
  }
  if ((policy.periodLimitDays === null) !== (policy.periodLimitUnit === null)) {
    errors.push({
      path: policy.periodLimitDays === null ? 'periodLimitDays' : 'periodLimitUnit',
      code: 'period_limit_incomplete',
      message: 'Set both the period limit and its unit.',
    });
  }
  if (policy.minNoticeDays > 0 && policy.maxBackdateDays > 0) {
    errors.push({
      path: 'maxBackdateDays',
      code: 'notice_and_backdate',
      message: 'A type has notice or backdating, not both.',
    });
  }
  if (policy.attachmentRequiredFromDays !== null && policy.attachmentMode !== 'optional') {
    errors.push({
      path: 'attachmentRequiredFromDays',
      code: 'attachment_threshold_mode',
      message: 'A threshold needs the optional attachment mode.',
    });
  }
  return errors;
}

// --- Dates ---------------------------------------------------------------------------------------

function parts(date: string): [number, number, number] {
  const [y = 1970, m = 1, d = 1] = date.split('-').map(Number);
  return [y, m, d];
}

function format(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** `date` plus `months` months, clamped to the month's last day (31 Aug + 6 = 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = parts(date);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return format(year, month, Math.min(d, daysInMonth(year, month)));
}

export function addYears(date: string, years: number): string {
  return addMonths(date, years * 12);
}

function addDaysTo(date: string, count: number): string {
  const [y, m, d] = parts(date);
  const value = new Date(Date.UTC(y, m - 1, d + count));
  return format(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
}

function daysBetweenInclusive(from: string, to: string): number {
  const [fy, fm, fd] = parts(from);
  const [ty, tm, td] = parts(to);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
}

export interface LeaveYear {
  readonly start: string;
  readonly end: string;
}

/**
 * The leave year containing `date` (LEV-02): the calendar year, or the year from the anniversary
 * of the join date (29 February anniversaries fall on 28 February in other years).
 */
export function leaveYearOf(date: string, basis: LeaveYearBasis, joinDate: string): LeaveYear {
  if (basis === 'calendar') {
    const [y] = parts(date);
    return { start: format(y, 1, 1), end: format(y, 12, 31) };
  }
  const [y] = parts(date);
  let start = anniversary(joinDate, y);
  if (start > date) {
    start = anniversary(joinDate, y - 1);
  }
  const [sy] = parts(start);
  return { start, end: addDaysTo(anniversary(joinDate, sy + 1), -1) };
}

/** The anniversary of `joinDate` in `year`. */
export function anniversary(joinDate: string, year: number): string {
  const [, m, d] = parts(joinDate);
  return format(year, m, Math.min(d, daysInMonth(year, m)));
}

/** The year after `year`. */
export function nextLeaveYear(year: LeaveYear, basis: LeaveYearBasis, joinDate: string): LeaveYear {
  return leaveYearOf(addDaysTo(year.end, 1), basis, joinDate);
}

/** The join date plus the eligibility months, clamped to the month's last day. */
export function eligibilityDate(joinDate: string, eligibilityMonths: number): string {
  return addMonths(joinDate, eligibilityMonths);
}

/** Rounds up to the next half day. */
export function roundUpToHalf(value: number): number {
  return Math.ceil(Math.round(value * 1000) / 500) / 2;
}

/**
 * The prorated first upfront grant with the calendar year (LEV-02): entitlement × the days from the
 * eligibility date to 31 December (inclusive) / the days in that year, rounded up to the half day.
 */
export function proratedGrant(entitlement: number, eligibleOn: string): number {
  const [y] = parts(eligibleOn);
  const remaining = daysBetweenInclusive(eligibleOn, format(y, 12, 31));
  const total = daysBetweenInclusive(format(y, 1, 1), format(y, 12, 31));
  return roundUpToHalf((entitlement * remaining) / total);
}

/** The monthly accrual of month `k` (1–12): the difference of the rounded cumulative totals. */
export function monthlyAccrual(entitlement: number, k: number): number {
  const total = (n: number) => Math.round((entitlement * n * 100) / 12) / 100;
  return Math.round((total(k) - total(k - 1)) * 100) / 100;
}

/** The dates of the first `count` milestone grants: the join date plus N, 2N, … years. */
export function milestoneDates(joinDate: string, years: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => addYears(joinDate, years * (index + 1)));
}

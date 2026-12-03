import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  integer,
  numeric,
  type PgTableExtraConfigValue,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
import { companies } from './org';
import type { EmploymentType } from './people';

/** Leave amounts are days with two decimals (LEV-03): requests in halves, accruals in hundredths. */
const days = () => numeric({ precision: 6, scale: 2, mode: 'number' });

export const LEAVE_YEAR_BASES = ['calendar', 'anniversary'] as const;
export type LeaveYearBasis = (typeof LEAVE_YEAR_BASES)[number];

/**
 * A company's leave settings (LEV-02): one row per company, created by the migration for existing
 * companies and through `CompanyLifecycle` for new ones. Tenant table with forced RLS; never deleted.
 */
export const leaveSettings = pgTable(
  'leave_settings',
  {
    companyId: uuid()
      .primaryKey()
      .references(() => companies.id),
    leaveYearBasis: text().$type<LeaveYearBasis>().notNull().default('calendar'),
    leaveStartDate: date({ mode: 'string' }).notNull().default(sql`current_date`),
    expiryWarningDays: integer().notNull().default(30),
    cancellationWindowDays: integer().notNull().default(30),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
    /** Null when set by the migration or the company's creation. */
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    check('leave_settings_basis', sql`${t.leaveYearBasis} in ('calendar', 'anniversary')`),
    check('leave_settings_expiry_warning_days', sql`${t.expiryWarningDays} between 0 and 90`),
    check(
      'leave_settings_cancellation_window_days',
      sql`${t.cancellationWindowDays} between 0 and 90`,
    ),
  ],
);

export type LeaveSettingsRow = typeof leaveSettings.$inferSelect;

export const LEAVE_CATEGORIES = [
  'annual',
  'sick',
  'menstrual',
  'maternity',
  'miscarriage',
  'paternity',
  'special',
  'long_rest',
  'religious',
  'other',
  'unpaid',
] as const;
export type LeaveCategory = (typeof LEAVE_CATEGORIES)[number];

export const LEAVE_COLORS = [
  'blue',
  'green',
  'amber',
  'red',
  'purple',
  'teal',
  'pink',
  'gray',
] as const;
export type LeaveColor = (typeof LEAVE_COLORS)[number];

/**
 * Leave types (LEV-01): per company, seeded from the templates in code. Archived, never deleted.
 * Tenant table with forced RLS (`tenant_isolation`).
 */
export const leaveTypes = pgTable(
  'leave_types',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    code: text().notNull(),
    name: text().notNull(),
    category: text().$type<LeaveCategory>().notNull(),
    description: text(),
    color: text().$type<LeaveColor>().notNull(),
    paid: boolean().notNull(),
    /** The template it came from; null for a custom type. */
    templateCode: text(),
    reviewedAt: timestamptz(),
    reviewedBy: uuid().references(() => users.id),
    sortOrder: integer().notNull().default(0),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('leave_types_company_id_id_key').on(t.companyId, t.id),
    unique('leave_types_company_code_key').on(t.companyId, t.code),
    check('leave_types_code_format', sql`${t.code} ~ '^[A-Z0-9_]{1,30}$'`),
    check('leave_types_name_length', sql`char_length(${t.name}) between 2 and 80`),
    check(
      'leave_types_category',
      sql`${t.category} in ('annual', 'sick', 'menstrual', 'maternity', 'miscarriage', 'paternity', 'special', 'long_rest', 'religious', 'other', 'unpaid')`,
    ),
    check('leave_types_description_length', sql`char_length(${t.description}) <= 500`),
    check(
      'leave_types_color',
      sql`${t.color} in ('blue', 'green', 'amber', 'red', 'purple', 'teal', 'pink', 'gray')`,
    ),
    check('leave_types_reviewed', sql`(${t.reviewedAt} is null) = (${t.reviewedBy} is null)`),
  ],
);

export type LeaveTypeRow = typeof leaveTypes.$inferSelect;

export const LEAVE_COUNTINGS = ['working_days', 'calendar_days'] as const;
export type LeaveCounting = (typeof LEAVE_COUNTINGS)[number];
export const ACCRUAL_METHODS = ['upfront', 'monthly', 'milestone', 'none'] as const;
export type AccrualMethod = (typeof ACCRUAL_METHODS)[number];
export const PERIOD_LIMIT_UNITS = ['month', 'leave_year', 'employment'] as const;
export type PeriodLimitUnit = (typeof PERIOD_LIMIT_UNITS)[number];
export const ATTACHMENT_MODES = ['none', 'optional', 'required'] as const;
export type AttachmentMode = (typeof ATTACHMENT_MODES)[number];
export const ELIGIBLE_GENDERS = ['any', 'female', 'male'] as const;
export type EligibleGender = (typeof ELIGIBLE_GENDERS)[number];

/**
 * Leave policies (LEV-02): one per type, with every rule a request and the ledger jobs apply.
 * Tenant table with forced RLS (`tenant_isolation`).
 */
export const leavePolicies = pgTable(
  'leave_policies',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    leaveTypeId: uuid().notNull(),
    counting: text().$type<LeaveCounting>().notNull().default('working_days'),
    tracksBalance: boolean().notNull().default(false),
    accrualMethod: text().$type<AccrualMethod>().notNull().default('none'),
    entitlementDays: days(),
    eligibilityMonths: integer().notNull().default(0),
    milestoneYears: integer(),
    firstYearProration: boolean().notNull().default(true),
    /** Null: no limit. */
    carryOverMaxDays: days().default(0),
    /** Null: carried days never expire. */
    carryOverExpiryMonths: integer(),
    negativeLimitDays: days().notNull().default(0),
    allowHalfDay: boolean().notNull().default(false),
    minNoticeDays: integer().notNull().default(0),
    maxBackdateDays: integer().notNull().default(0),
    maxDaysPerRequest: days(),
    periodLimitDays: days(),
    periodLimitUnit: text().$type<PeriodLimitUnit>(),
    attachmentMode: text().$type<AttachmentMode>().notNull().default('optional'),
    attachmentRequiredFromDays: integer(),
    eligibleEmploymentTypes: text()
      .array()
      .$type<EmploymentType[]>()
      .notNull()
      .default(sql`'{permanent,contract,probation,intern,freelance}'`),
    eligibleGender: text().$type<EligibleGender>().notNull().default('any'),
    selfService: boolean().notNull().default(true),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_policies_company_type_key').on(t.companyId, t.leaveTypeId),
    foreignKey({
      name: 'leave_policies_type_fk',
      columns: [t.companyId, t.leaveTypeId],
      foreignColumns: [leaveTypes.companyId, leaveTypes.id],
    }),
    check('leave_policies_counting', sql`${t.counting} in ('working_days', 'calendar_days')`),
    check(
      'leave_policies_accrual_method',
      sql`${t.accrualMethod} in ('upfront', 'monthly', 'milestone', 'none')`,
    ),
    check(
      'leave_policies_ranges',
      sql`${t.eligibilityMonths} between 0 and 120 and ${t.negativeLimitDays} between 0 and 30 and ${t.minNoticeDays} between 0 and 90 and ${t.maxBackdateDays} between 0 and 60`,
    ),
    check(
      'leave_policies_period_limit_unit',
      sql`${t.periodLimitUnit} in ('month', 'leave_year', 'employment')`,
    ),
    check(
      'leave_policies_attachment_mode',
      sql`${t.attachmentMode} in ('none', 'optional', 'required')`,
    ),
    check('leave_policies_eligible_gender', sql`${t.eligibleGender} in ('any', 'female', 'male')`),
    check(
      'leave_policies_employment_types',
      sql`cardinality(${t.eligibleEmploymentTypes}) > 0 and ${t.eligibleEmploymentTypes} <@ '{permanent,contract,probation,intern,freelance}'::text[]`,
    ),
  ],
);

export type LeavePolicyRow = typeof leavePolicies.$inferSelect;

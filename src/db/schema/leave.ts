import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  type PgTableExtraConfigValue,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { approvalInstances } from './approvals';
import { bytea, timestamptz } from './columns';
import { users } from './iam';
import { companies } from './org';
import { type EmploymentType, employees } from './people';
import { files } from './platform';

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

export const LEDGER_ENTRY_TYPES = [
  'grant',
  'accrual',
  'usage',
  'adjustment',
  'carry_over',
  'expiry',
  'reversal',
] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

export const LEDGER_REASON_CODES = [
  'opening_balance',
  'correction',
  'extra_grant',
  'payout',
  'other',
  'approval',
  'cancellation',
  'recount',
  'employment_ended',
  'hr',
] as const;
export type LedgerReasonCode = (typeof LEDGER_REASON_CODES)[number];

/**
 * The leave balance ledger (LEV-03): append-only, `erp_app` may only read and insert. Balances are
 * sums of rows, never stored. Every writer derives an idempotency key, unique per company, so a
 * rerun writes nothing. Tenant table with forced RLS (`tenant_isolation`).
 */
export const leaveLedger = pgTable(
  'leave_ledger',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    leaveTypeId: uuid().notNull(),
    periodStart: date({ mode: 'string' }).notNull(),
    periodEnd: date({ mode: 'string' }).notNull(),
    entryType: text().$type<LedgerEntryType>().notNull(),
    days: days().notNull(),
    effectiveDate: date({ mode: 'string' }).notNull(),
    expiresOn: date({ mode: 'string' }),
    reasonCode: text().$type<LedgerReasonCode>(),
    note: text(),
    leaveRequestId: uuid(),
    leaveCancellationId: uuid(),
    bulkGrantId: uuid(),
    balanceImportId: uuid(),
    idempotencyKey: text().notNull(),
    createdBy: uuid().references(() => users.id),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_ledger_idempotency_key').on(t.companyId, t.idempotencyKey),
    index('leave_ledger_balance_idx').on(t.companyId, t.employeeId, t.leaveTypeId, t.periodStart),
    index('leave_ledger_request_idx').on(t.companyId, t.leaveRequestId),
    index('leave_ledger_effective_idx').on(t.companyId, t.effectiveDate),
    foreignKey({
      name: 'leave_ledger_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'leave_ledger_type_fk',
      columns: [t.companyId, t.leaveTypeId],
      foreignColumns: [leaveTypes.companyId, leaveTypes.id],
    }),
    check(
      'leave_ledger_entry_type',
      sql`${t.entryType} in ('grant', 'accrual', 'usage', 'adjustment', 'carry_over', 'expiry', 'reversal')`,
    ),
    check(
      'leave_ledger_days_sign',
      sql`${t.days} <> 0 and (${t.entryType} not in ('grant', 'accrual', 'reversal') or ${t.days} > 0) and (${t.entryType} not in ('usage', 'expiry') or ${t.days} < 0)`,
    ),
    check(
      'leave_ledger_expires_on',
      sql`${t.expiresOn} is null or (${t.entryType} = 'carry_over' and ${t.days} > 0)`,
    ),
    check('leave_ledger_period', sql`${t.periodEnd} >= ${t.periodStart}`),
    check(
      'leave_ledger_reason_code',
      sql`${t.reasonCode} in ('opening_balance', 'correction', 'extra_grant', 'payout', 'other', 'approval', 'cancellation', 'recount', 'employment_ended', 'hr')`,
    ),
    check('leave_ledger_note_length', sql`char_length(${t.note}) between 1 and 500`),
    check(
      'leave_ledger_adjustment_note',
      sql`${t.entryType} <> 'adjustment' or ${t.note} is not null`,
    ),
    check(
      'leave_ledger_idempotency_key_length',
      sql`char_length(${t.idempotencyKey}) between 1 and 200`,
    ),
  ],
);

export type LeaveLedgerRow = typeof leaveLedger.$inferSelect;

export interface ReconciliationIssue {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly employeeId: string | null;
  readonly leaveTypeId: string | null;
  readonly periodStart: string | null;
  readonly detail: string;
}

/**
 * Reconciliation runs (LEV-03): every invariant of the ledger checked per company, nightly or on
 * demand. Runs older than 90 days are deleted. Tenant table with forced RLS (`tenant_isolation`).
 */
export const leaveReconciliationRuns = pgTable(
  'leave_reconciliation_runs',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    trigger: text().$type<'schedule' | 'manual' | 'cli'>().notNull(),
    status: text().$type<'running' | 'completed' | 'failed'>().notNull().default('running'),
    startedAt: timestamptz().notNull().defaultNow(),
    finishedAt: timestamptz(),
    checkedCount: integer().notNull().default(0),
    issueCount: integer().notNull().default(0),
    errorCount: integer().notNull().default(0),
    issues: jsonb().$type<ReconciliationIssue[]>().notNull().default(sql`'[]'::jsonb`),
    createdBy: uuid().references(() => users.id),
  },
  (t) => [
    index('leave_reconciliation_runs_company_started_idx').on(t.companyId, t.startedAt.desc()),
    check('leave_reconciliation_runs_trigger', sql`${t.trigger} in ('schedule', 'manual', 'cli')`),
    check(
      'leave_reconciliation_runs_status',
      sql`${t.status} in ('running', 'completed', 'failed')`,
    ),
  ],
);

export type LeaveReconciliationRunRow = typeof leaveReconciliationRuns.$inferSelect;

export const LEAVE_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type LeaveRequestStatus = (typeof LEAVE_REQUEST_STATUSES)[number];
export const HALF_DAY_PARTS = ['first_half', 'second_half'] as const;
export type HalfDayPart = (typeof HALF_DAY_PARTS)[number];
export const LEAVE_CANCEL_KINDS = [
  'withdrawn',
  'cancellation_approved',
  'hr',
  'employment_ended',
  'no_days_left',
] as const;
export type LeaveCancelKind = (typeof LEAVE_CANCEL_KINDS)[number];

/**
 * Leave requests (LEV-04, LEV-05): one per request, with its status kept by the leave module;
 * approval goes through the engine (`approval_instance_id`), HR-recorded leave has none. Tenant
 * table with forced RLS; never deleted.
 */
export const leaveRequests = pgTable(
  'leave_requests',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    leaveTypeId: uuid().notNull(),
    startDate: date({ mode: 'string' }).notNull(),
    endDate: date({ mode: 'string' }).notNull(),
    halfDayPart: text().$type<HalfDayPart>(),
    daysCount: days().notNull(),
    reason: text().notNull(),
    attachmentFileId: uuid().references(() => files.id),
    handoverEmployeeId: uuid(),
    status: text().$type<LeaveRequestStatus>().notNull().default('pending'),
    origin: text().$type<'self' | 'hr'>().notNull().default('self'),
    approvalInstanceId: uuid(),
    decidedAt: timestamptz(),
    decisionNote: text(),
    cancelledAt: timestamptz(),
    cancelKind: text().$type<LeaveCancelKind>(),
    cancelReason: text(),
    idempotencyKey: text().notNull(),
    requestHash: bytea().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_requests_company_id_id_key').on(t.companyId, t.id),
    unique('leave_requests_idempotency_key').on(t.companyId, t.employeeId, t.idempotencyKey),
    index('leave_requests_company_employee_start_idx').on(t.companyId, t.employeeId, t.startDate),
    index('leave_requests_company_status_start_idx').on(t.companyId, t.status, t.startDate),
    index('leave_requests_company_type_start_idx').on(t.companyId, t.leaveTypeId, t.startDate),
    foreignKey({
      name: 'leave_requests_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'leave_requests_type_fk',
      columns: [t.companyId, t.leaveTypeId],
      foreignColumns: [leaveTypes.companyId, leaveTypes.id],
    }),
    foreignKey({
      name: 'leave_requests_handover_fk',
      columns: [t.companyId, t.handoverEmployeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'leave_requests_instance_fk',
      columns: [t.companyId, t.approvalInstanceId],
      foreignColumns: [approvalInstances.companyId, approvalInstances.id],
    }),
    check('leave_requests_dates', sql`${t.endDate} >= ${t.startDate}`),
    check(
      'leave_requests_half_day',
      sql`${t.halfDayPart} is null or (${t.halfDayPart} in ('first_half', 'second_half') and ${t.startDate} = ${t.endDate})`,
    ),
    check('leave_requests_days_count', sql`${t.daysCount} >= 0`),
    check('leave_requests_reason_length', sql`char_length(${t.reason}) between 3 and 500`),
    check(
      'leave_requests_status',
      sql`${t.status} in ('pending', 'approved', 'rejected', 'cancelled')`,
    ),
    check('leave_requests_origin', sql`${t.origin} in ('self', 'hr')`),
    check(
      'leave_requests_cancel_kind',
      sql`${t.cancelKind} in ('withdrawn', 'cancellation_approved', 'hr', 'employment_ended', 'no_days_left')`,
    ),
    check(
      'leave_requests_cancelled',
      sql`(${t.status} = 'cancelled') = (${t.cancelKind} is not null)`,
    ),
  ],
);

export type LeaveRequestRow = typeof leaveRequests.$inferSelect;

export const LEAVE_DAY_PORTIONS = ['full', 'first_half', 'second_half'] as const;
export type LeaveDayPortion = (typeof LEAVE_DAY_PORTIONS)[number];

/**
 * The counted days of a request (LEV-04): one row per date. Active while the request is pending or
 * approved and the day was not freed. An exclusion constraint on (employee, date, slot) among
 * active days keeps two requests from sharing a slot (hand-written migration; `slot` is a
 * generated `int4range`). Tenant table with forced RLS.
 */
export const leaveRequestDays = pgTable(
  'leave_request_days',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    leaveRequestId: uuid().notNull(),
    employeeId: uuid().notNull(),
    date: date({ mode: 'string' }).notNull(),
    portion: text().$type<LeaveDayPortion>().notNull(),
    amount: numeric({ precision: 3, scale: 1, mode: 'number' }).notNull(),
    periodStart: date({ mode: 'string' }).notNull(),
    active: boolean().notNull().default(true),
    freedReason: text().$type<'recount' | 'employment_ended'>(),
  },
  (t): PgTableExtraConfigValue[] => [
    index('leave_request_days_company_date_active_idx')
      .on(t.companyId, t.date)
      .where(sql`${t.active}`),
    index('leave_request_days_company_request_idx').on(t.companyId, t.leaveRequestId),
    foreignKey({
      name: 'leave_request_days_request_fk',
      columns: [t.companyId, t.leaveRequestId],
      foreignColumns: [leaveRequests.companyId, leaveRequests.id],
    }),
    foreignKey({
      name: 'leave_request_days_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    check('leave_request_days_portion', sql`${t.portion} in ('full', 'first_half', 'second_half')`),
    check(
      'leave_request_days_amount',
      sql`(${t.portion} = 'full' and ${t.amount} = 1) or (${t.portion} <> 'full' and ${t.amount} = 0.5)`,
    ),
    check(
      'leave_request_days_freed_reason',
      sql`${t.freedReason} in ('recount', 'employment_ended')`,
    ),
  ],
);

export type LeaveRequestDayRow = typeof leaveRequestDays.$inferSelect;

/**
 * Requests to cancel an approved leave (LEV-05), approved through the engine. At most one pending
 * per leave. Tenant table with forced RLS; never deleted.
 */
export const leaveCancellations = pgTable(
  'leave_cancellations',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    leaveRequestId: uuid().notNull(),
    employeeId: uuid().notNull(),
    reason: text().notNull(),
    status: text().$type<LeaveRequestStatus>().notNull().default('pending'),
    approvalInstanceId: uuid(),
    decidedAt: timestamptz(),
    decisionNote: text(),
    idempotencyKey: text().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_cancellations_company_id_id_key').on(t.companyId, t.id),
    unique('leave_cancellations_idempotency_key').on(t.companyId, t.employeeId, t.idempotencyKey),
    uniqueIndex('leave_cancellations_pending_key')
      .on(t.companyId, t.leaveRequestId)
      .where(sql`${t.status} = 'pending'`),
    foreignKey({
      name: 'leave_cancellations_request_fk',
      columns: [t.companyId, t.leaveRequestId],
      foreignColumns: [leaveRequests.companyId, leaveRequests.id],
    }),
    foreignKey({
      name: 'leave_cancellations_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'leave_cancellations_instance_fk',
      columns: [t.companyId, t.approvalInstanceId],
      foreignColumns: [approvalInstances.companyId, approvalInstances.id],
    }),
    check('leave_cancellations_reason_length', sql`char_length(${t.reason}) between 5 and 500`),
    check(
      'leave_cancellations_status',
      sql`${t.status} in ('pending', 'approved', 'rejected', 'cancelled')`,
    ),
  ],
);

export type LeaveCancellationRow = typeof leaveCancellations.$inferSelect;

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
    // LEV-08: bulk grants are never deleted. Imports are deleted after 30 days while their rows
    // stay, so `balance_import_id` has no foreign key.
    foreignKey({
      name: 'leave_ledger_bulk_grant_fk',
      columns: [t.companyId, t.bulkGrantId],
      foreignColumns: [leaveBulkGrants.companyId, leaveBulkGrants.id],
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

export const BULK_GRANT_MODES = ['policy', 'fixed'] as const;
export type BulkGrantMode = (typeof BULK_GRANT_MODES)[number];

/**
 * Bulk grants (LEV-08): one per confirmed "Beri hak cuti massal", for at most 1,000 employees.
 * Policy mode writes the tick's own grant rows (so the tick never grants that leave year again);
 * fixed mode writes `adjustment` rows with `extra_grant`. Tenant table with forced RLS; never
 * updated or deleted.
 */
export const leaveBulkGrants = pgTable(
  'leave_bulk_grants',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    leaveTypeId: uuid().notNull(),
    /** The date that picks each employee's leave year (the year's first day with the calendar basis). */
    periodStart: date({ mode: 'string' }).notNull(),
    mode: text().$type<BulkGrantMode>().notNull(),
    /** Fixed mode only. */
    days: days(),
    note: text().notNull(),
    /** Employees who received days. */
    employeeCount: integer().notNull(),
    /** Employees left out with a skip reason. */
    skippedCount: integer().notNull(),
    idempotencyKey: text().notNull(),
    requestHash: bytea().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_bulk_grants_company_id_id_key').on(t.companyId, t.id),
    unique('leave_bulk_grants_idempotency_key').on(t.companyId, t.idempotencyKey),
    index('leave_bulk_grants_company_created_idx').on(t.companyId, t.createdAt.desc()),
    foreignKey({
      name: 'leave_bulk_grants_type_fk',
      columns: [t.companyId, t.leaveTypeId],
      foreignColumns: [leaveTypes.companyId, leaveTypes.id],
    }),
    check('leave_bulk_grants_mode', sql`${t.mode} in ('policy', 'fixed')`),
    check(
      'leave_bulk_grants_days',
      sql`(${t.mode} = 'policy' and ${t.days} is null) or (${t.mode} = 'fixed' and ${t.days} > 0)`,
    ),
    check('leave_bulk_grants_note_length', sql`char_length(${t.note}) between 1 and 500`),
    check('leave_bulk_grants_counts', sql`${t.employeeCount} >= 0 and ${t.skippedCount} >= 0`),
  ],
);

export type LeaveBulkGrantRow = typeof leaveBulkGrants.$inferSelect;

export const LEAVE_BALANCE_IMPORT_STATUSES = [
  'validating',
  'validated',
  'importing',
  'completed',
  'failed',
  'cancelled',
] as const;
export type LeaveBalanceImportStatus = (typeof LEAVE_BALANCE_IMPORT_STATUSES)[number];

export const LEAVE_BALANCE_IMPORT_FORMATS = ['xlsx', 'csv'] as const;
export type LeaveBalanceImportFormat = (typeof LEAVE_BALANCE_IMPORT_FORMATS)[number];

/** Why a whole opening-balance import failed (LEV-08, as PPL-04). */
export const LEAVE_BALANCE_IMPORT_ERROR_CODES = [
  'IMPORT_FILE_INVALID',
  'IMPORT_MISSING_COLUMNS',
  'IMPORT_EMPTY',
  'IMPORT_TOO_MANY_ROWS',
  'IMPORT_FAILED',
  'IMPORT_STALLED',
] as const;
export type LeaveBalanceImportErrorCode = (typeof LEAVE_BALANCE_IMPORT_ERROR_CODES)[number];

/**
 * Opening-balance imports (LEV-08): one uploaded spreadsheet of remaining leave, validated and then
 * committed by jobs on the `leave` queue, as the PPL-04 employee import. Tenant table with forced
 * RLS; at most one import per company is validating or importing (partial unique index). Imports
 * and their rows are deleted after 30 days; the ledger rows they wrote stay.
 */
export const leaveBalanceImports = pgTable(
  'leave_balance_imports',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    /** The `import` file (PLT-02) of the same company. */
    fileId: uuid()
      .notNull()
      .references(() => files.id),
    format: text().$type<LeaveBalanceImportFormat>().notNull(),
    status: text().$type<LeaveBalanceImportStatus>().notNull().default('validating'),
    /** The file's header row as written, for the error report. */
    headers: jsonb().$type<string[]>(),
    totalRows: integer().notNull().default(0),
    validRows: integer().notNull().default(0),
    invalidRows: integer().notNull().default(0),
    importedRows: integer().notNull().default(0),
    skippedRows: integer().notNull().default(0),
    /** Progress of the running job: rows validated, or rows imported. */
    processedRows: integer().notNull().default(0),
    errorCode: text().$type<LeaveBalanceImportErrorCode>(),
    errorDetail: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    confirmedAt: timestamptz(),
    confirmedBy: uuid().references(() => users.id),
    completedAt: timestamptz(),
  },
  (t) => [
    unique('leave_balance_imports_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('leave_balance_imports_file_id_key').on(t.fileId),
    uniqueIndex('leave_balance_imports_company_running_key')
      .on(t.companyId)
      .where(sql`${t.status} in ('validating', 'importing')`),
    index('leave_balance_imports_company_created_idx').on(
      t.companyId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    check(
      'leave_balance_imports_status',
      sql`${t.status} in ('validating', 'validated', 'importing', 'completed', 'failed', 'cancelled')`,
    ),
    check('leave_balance_imports_format', sql`${t.format} in ('xlsx', 'csv')`),
    check(
      'leave_balance_imports_counts',
      sql`${t.totalRows} >= 0 and ${t.validRows} >= 0 and ${t.invalidRows} >= 0 and ${t.importedRows} >= 0 and ${t.skippedRows} >= 0 and ${t.processedRows} >= 0`,
    ),
  ],
);

export type LeaveBalanceImportRow = typeof leaveBalanceImports.$inferSelect;

export const LEAVE_BALANCE_IMPORT_ROW_STATUSES = [
  'valid',
  'invalid',
  'imported',
  'skipped',
] as const;
export type LeaveBalanceImportRowStatus = (typeof LEAVE_BALANCE_IMPORT_ROW_STATUSES)[number];

/** The opening-balance import columns (LEV-08), in template order; also the header row. */
export const BALANCE_IMPORT_COLUMNS = [
  'nomor_pegawai',
  'kode_cuti',
  'saldo',
  'saldo_terbawa',
  'terbawa_berlaku_sampai',
  'catatan',
] as const;
export type BalanceImportColumn = (typeof BALANCE_IMPORT_COLUMNS)[number];

/** Every `{ field, code }` code an opening-balance row can get (LEV-08). The web translates them. */
export const BALANCE_IMPORT_ROW_ERROR_CODES = [
  'required',
  'invalid_length',
  'invalid_number',
  'invalid_step',
  'out_of_range',
  'invalid_date',
  'before_start_date',
  'duplicate_in_file',
  'employee_not_found',
  'leave_type_not_found',
  'leave_type_not_tracked',
  'opening_balance_exists',
  'not_imported',
] as const;
export type BalanceImportRowErrorCode = (typeof BALANCE_IMPORT_ROW_ERROR_CODES)[number];

export interface BalanceImportRowError {
  readonly field: BalanceImportColumn;
  readonly code: BalanceImportRowErrorCode;
}

/** What an opening-balance row holds: the cells as written and the normalized values. */
export interface BalanceImportRowData {
  /** The cells in the order of `leave_balance_imports.headers`, as text. */
  readonly cells: string[];
  /** The normalized values by column (numbers as decimal text with a dot, dates `YYYY-MM-DD`). */
  readonly values: Record<string, string | null>;
}

/**
 * The rows of an opening-balance import (LEV-08). Tenant table with forced RLS; rows cascade with
 * their import. `employee_id` and `leave_type_id` are set once the row's codes resolve.
 */
export const leaveBalanceImportRows = pgTable(
  'leave_balance_import_rows',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    importId: uuid().notNull(),
    /** The spreadsheet row number (the header is row 1). */
    rowNo: integer().notNull(),
    data: jsonb().$type<BalanceImportRowData>().notNull(),
    errors: jsonb().$type<BalanceImportRowError[]>().notNull().default(sql`'[]'::jsonb`),
    status: text().$type<LeaveBalanceImportRowStatus>().notNull(),
    employeeId: uuid(),
    leaveTypeId: uuid(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('leave_balance_import_rows_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('leave_balance_import_rows_import_row_key').on(t.companyId, t.importId, t.rowNo),
    index('leave_balance_import_rows_import_status_idx').on(
      t.companyId,
      t.importId,
      t.status,
      t.rowNo,
    ),
    foreignKey({
      name: 'leave_balance_import_rows_import_fk',
      columns: [t.companyId, t.importId],
      foreignColumns: [leaveBalanceImports.companyId, leaveBalanceImports.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'leave_balance_import_rows_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'leave_balance_import_rows_type_fk',
      columns: [t.companyId, t.leaveTypeId],
      foreignColumns: [leaveTypes.companyId, leaveTypes.id],
    }),
    check('leave_balance_import_rows_row_no', sql`${t.rowNo} >= 2`),
    check(
      'leave_balance_import_rows_status',
      sql`${t.status} in ('valid', 'invalid', 'imported', 'skipped')`,
    ),
  ],
);

export type LeaveBalanceImportRowRecord = typeof leaveBalanceImportRows.$inferSelect;

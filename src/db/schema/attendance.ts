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
  pgView,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { approvalInstances } from './approvals';
import { bytea, type Timezone, timestamptz } from './columns';
import { users } from './iam';
import { companies, workLocations } from './org';
import { employees, type WorkArrangement } from './people';
import { files } from './platform';

export const HOLIDAY_TYPES = ['national', 'collective_leave', 'company'] as const;
export type HolidayType = (typeof HOLIDAY_TYPES)[number];

/** Types of the group calendar (`company_id IS NULL`). Company rows are always `company`. */
export const GROUP_HOLIDAY_TYPES = ['national', 'collective_leave'] as const;
export type GroupHolidayType = (typeof GROUP_HOLIDAY_TYPES)[number];

/**
 * Holidays (ATT-01): one row per date. A mixed table (ADR 0009), like `files`: the group calendar
 * (national holidays and collective leave) has `company_id IS NULL`, company holidays belong to their
 * company. RLS is forced: `tenant_isolation` for company rows, `shared_read` so every company reads
 * the group rows, `tenant_or_group_insert` and `shared_update` so group rows are written only in the
 * group context. Archived rows are ignored everywhere; rows are never deleted.
 */
export const holidays = pgTable(
  'holidays',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    /** Null for the group calendar. */
    companyId: uuid().references(() => companies.id),
    date: date({ mode: 'string' }).notNull(),
    name: text().notNull(),
    type: text().$type<HolidayType>().notNull(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    // One name per date and calendar among active rows. The group calendar is the nil UUID here.
    uniqueIndex('holidays_calendar_date_name_key')
      .on(
        sql`coalesce(${t.companyId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        t.date,
        sql`lower(${t.name})`,
      )
      .where(sql`${t.archivedAt} is null`),
    index('holidays_company_date_idx').on(t.companyId, t.date),
    check('holidays_name_length', sql`char_length(${t.name}) between 2 and 100`),
    check('holidays_type', sql`${t.type} in ('national', 'collective_leave', 'company')`),
    check(
      'holidays_type_by_calendar',
      sql`(${t.companyId} is null) = (${t.type} in ('national', 'collective_leave'))`,
    ),
  ],
);

export type HolidayRow = typeof holidays.$inferSelect;

/**
 * A company's exclusion of a group holiday (ATT-01): the company works on that date. A tenant table
 * with forced RLS (`tenant_isolation`). One row per company and group holiday; switching the
 * observance back on deletes it.
 */
export const holidayExclusions = pgTable(
  'holiday_exclusions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    /** A group holiday (`company_id IS NULL`), checked by the service. */
    holidayId: uuid()
      .notNull()
      .references(() => holidays.id),
    reason: text(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('holiday_exclusions_company_holiday_key').on(t.companyId, t.holidayId),
    index('holiday_exclusions_holiday_idx').on(t.holidayId),
    check('holiday_exclusions_reason_length', sql`char_length(${t.reason}) between 1 and 200`),
  ],
);

export type HolidayExclusionRow = typeof holidayExclusions.$inferSelect;

export const SCHEDULE_TYPES = ['fixed', 'flexible'] as const;
export type ScheduleType = (typeof SCHEDULE_TYPES)[number];

/**
 * One stored day of a schedule (ATT-02): fixed `{ working, start, end }`, flexible
 * `{ working, requiredMinutes, latestStart }`. Times are local `HH:mm`.
 */
export interface StoredScheduleDay {
  readonly working: boolean;
  readonly start?: string | null;
  readonly end?: string | null;
  readonly requiredMinutes?: number | null;
  readonly latestStart?: string | null;
}

/**
 * Work schedules (ATT-02). A tenant table: forced RLS with `tenant_isolation`. `days` holds seven
 * entries keyed by ISO weekday `1` to `7`. Exactly one schedule per company is the default (partial
 * unique index); its working days are the company work week (ORG-07). Archived, never deleted.
 */
export const workSchedules = pgTable(
  'work_schedules',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    /** Upper case, unique per company (archived ones included). */
    code: text().notNull(),
    name: text().notNull(),
    type: text().$type<ScheduleType>().notNull(),
    days: jsonb().$type<Record<string, StoredScheduleDay>>().notNull(),
    /** Deducted from presence time to get worked minutes (ATT-07). */
    breakMinutes: integer().notNull().default(0),
    lateGraceMinutes: integer().notNull().default(0),
    /** Fixed schedules only. */
    earlyOutGraceMinutes: integer().notNull().default(0),
    isDefault: boolean().notNull().default(false),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('work_schedules_company_id_id_key').on(t.companyId, t.id),
    unique('work_schedules_company_code_key').on(t.companyId, t.code),
    uniqueIndex('work_schedules_company_default_key').on(t.companyId).where(sql`${t.isDefault}`),
    check('work_schedules_code_format', sql`${t.code} ~ '^[A-Z0-9-]{1,20}$'`),
    check('work_schedules_name_length', sql`char_length(${t.name}) between 2 and 80`),
    check('work_schedules_type', sql`${t.type} in ('fixed', 'flexible')`),
    check('work_schedules_days', sql`jsonb_typeof(${t.days}) = 'object'`),
    check('work_schedules_break_minutes', sql`${t.breakMinutes} between 0 and 240`),
    check('work_schedules_late_grace_minutes', sql`${t.lateGraceMinutes} between 0 and 120`),
    check(
      'work_schedules_early_out_grace_minutes',
      sql`${t.earlyOutGraceMinutes} between 0 and 120`,
    ),
    check(
      'work_schedules_default_active',
      sql`not (${t.isDefault} and ${t.archivedAt} is not null)`,
    ),
  ],
);

export type WorkScheduleRow = typeof workSchedules.$inferSelect;

/**
 * Schedule assignments (ATT-02): an employee follows a schedule from `effective_from` to
 * `effective_to` (both included; null is open-ended). A tenant table: forced RLS with
 * `tenant_isolation`. An employee's assignments never overlap (a `btree_gist` exclusion constraint
 * on the date range, in the hand-written migration). Without an assignment covering a date, the
 * company's default schedule applies. Future assignments replaced by a new one are deleted
 * (`cancel`); ended employments keep theirs as history.
 */
export const employeeSchedules = pgTable(
  'employee_schedules',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    scheduleId: uuid().notNull(),
    effectiveFrom: date({ mode: 'string' }).notNull(),
    effectiveTo: date({ mode: 'string' }),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('employee_schedules_company_id_id_key').on(t.companyId, t.id),
    foreignKey({
      name: 'employee_schedules_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'employee_schedules_schedule_fk',
      columns: [t.companyId, t.scheduleId],
      foreignColumns: [workSchedules.companyId, workSchedules.id],
    }),
    index('employee_schedules_company_employee_idx').on(t.companyId, t.employeeId, t.effectiveFrom),
    index('employee_schedules_company_schedule_idx').on(t.companyId, t.scheduleId),
    check(
      'employee_schedules_dates',
      sql`${t.effectiveTo} is null or ${t.effectiveTo} >= ${t.effectiveFrom}`,
    ),
  ],
);

export type EmployeeScheduleRow = typeof employeeSchedules.$inferSelect;

/** `record`: store and show the distance only. `flag`: flag events outside every location (ATT-03). */
export const LOCATION_MODES = ['record', 'flag'] as const;
export type LocationMode = (typeof LOCATION_MODES)[number];

/**
 * The attendance policy (ATT-03): one row per company (the primary key), created with the company
 * and backfilled for existing ones. A tenant table: forced RLS with `tenant_isolation`; the row lives
 * as long as its company, so `erp_app` may not delete it.
 */
export const attendancePolicies = pgTable(
  'attendance_policies',
  {
    companyId: uuid()
      .primaryKey()
      .references(() => companies.id),
    requireLocation: boolean().notNull().default(true),
    locationMode: text().$type<LocationMode>().notNull().default('flag'),
    flaggedArrangements: text()
      .array()
      .$type<WorkArrangement[]>()
      .notNull()
      .default(sql`'{office}'`),
    noteRequiredWhenFlagged: boolean().notNull().default(false),
    accuracyThresholdM: integer().notNull().default(100),
    /** Null: no limit. */
    clockInEarlyMinutes: integer().default(120),
    maxShiftHours: integer().notNull().default(16),
    allowOffline: boolean().notNull().default(true),
    offlineMaxAgeHours: integer().notNull().default(72),
    locationRetentionDays: integer().notNull().default(365),
    /**
     * ATT-07: days from this local date on get rows for every employee (pending, absent, ...);
     * earlier days only when they have clock events. The service always sets it: the company's
     * local creation date, or the migration date for existing companies.
     */
    attendanceStartDate: date({ mode: 'string' }).notNull().default(sql`current_date`),
    /** ATT-11: minutes after the expected end before the clock-out reminder; null: no reminders. */
    clockOutReminderMinutes: integer().default(60),
    /** ATT-12: how many days back an employee may ask for a correction (1 to 60). */
    correctionWindowDays: integer().notNull().default(7),
    /** ATT-12: pending and approved corrections per employee and month (1 to 31); null: no limit. */
    correctionMonthlyLimit: integer(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
    /** Null when set by a migration, the CLI or the company's creation. */
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    check('attendance_policies_location_mode', sql`${t.locationMode} in ('record', 'flag')`),
    check(
      'attendance_policies_flagged_arrangements',
      sql`${t.flaggedArrangements} <@ '{office,remote,hybrid,field}'::text[]`,
    ),
    check(
      'attendance_policies_accuracy_threshold_m',
      sql`${t.accuracyThresholdM} between 10 and 1000`,
    ),
    check(
      'attendance_policies_clock_in_early_minutes',
      sql`${t.clockInEarlyMinutes} between 0 and 720`,
    ),
    check('attendance_policies_max_shift_hours', sql`${t.maxShiftHours} between 4 and 24`),
    check(
      'attendance_policies_clock_out_reminder_minutes',
      sql`${t.clockOutReminderMinutes} between 15 and 480`,
    ),
    check(
      'attendance_policies_offline_max_age_hours',
      sql`${t.offlineMaxAgeHours} between 1 and 168`,
    ),
    check(
      'attendance_policies_location_retention_days',
      sql`${t.locationRetentionDays} between 90 and 1825`,
    ),
    check(
      'attendance_policies_correction_window_days',
      sql`${t.correctionWindowDays} between 1 and 60`,
    ),
    check(
      'attendance_policies_correction_monthly_limit',
      sql`${t.correctionMonthlyLimit} between 1 and 31`,
    ),
  ],
);

export type AttendancePolicyRow = typeof attendancePolicies.$inferSelect;

/** The version of the consent text an employee accepted (ATT-04). */
export const attendanceConsents = pgTable(
  'attendance_consents',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    version: integer().notNull(),
    acceptedAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('attendance_consents_company_employee_version_key').on(
      t.companyId,
      t.employeeId,
      t.version,
    ),
    foreignKey({
      name: 'attendance_consents_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    check('attendance_consents_version', sql`${t.version} >= 1`),
  ],
);

export type AttendanceConsentRow = typeof attendanceConsents.$inferSelect;

export const CLOCK_EVENT_KINDS = ['in', 'out'] as const;
export type ClockEventKind = (typeof CLOCK_EVENT_KINDS)[number];

export const ATTENDANCE_EVENT_FLAGS = [
  'outside_location',
  'low_accuracy',
  'no_location',
  'offline',
  'manual',
  'correction',
] as const;
export type AttendanceEventFlag = (typeof ATTENDANCE_EVENT_FLAGS)[number];

/**
 * `online`, `offline` (ATT-06), `hr` (a missing clock-out recorded by HR, ATT-11), `correction`
 * (added by an approved or HR-applied correction, ATT-12); `native` later.
 */
export const ATTENDANCE_EVENT_SOURCES = [
  'online',
  'offline',
  'native',
  'hr',
  'correction',
] as const;
export type AttendanceEventSource = (typeof ATTENDANCE_EVENT_SOURCES)[number];

export const ATTENDANCE_CORRECTION_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type AttendanceCorrectionStatus = (typeof ATTENDANCE_CORRECTION_STATUSES)[number];

/** `self`: asked by the employee, through approval. `hr`: applied directly by HR. */
export const ATTENDANCE_CORRECTION_ORIGINS = ['self', 'hr'] as const;
export type AttendanceCorrectionOrigin = (typeof ATTENDANCE_CORRECTION_ORIGINS)[number];

/**
 * One item of a correction (ATT-12): add a clock event at a local time of the corrected day (a
 * clock-out on the next date with `nextDay`), or void an active event of that day.
 */
export type StoredCorrectionChange =
  | {
      readonly action: 'add';
      readonly kind: ClockEventKind;
      readonly time: string;
      readonly nextDay: boolean;
    }
  | { readonly action: 'void'; readonly eventId: string };

/** One event of a stored day summary (ATT-12): `void` and `add` mark what the correction changes. */
export interface CorrectionSummaryEvent {
  readonly id: string | null;
  readonly kind: ClockEventKind;
  readonly occurredAt: string;
  readonly source: AttendanceEventSource;
  readonly change: 'none' | 'void' | 'add';
}

/** The corrected day as computed (ATT-07 rules) before or after the correction. */
export interface CorrectionDaySummary {
  readonly status: AttendanceDayStatus | null;
  readonly workedMinutes: number;
  readonly lateMinutes: number;
  readonly events: CorrectionSummaryEvent[];
}

/**
 * Attendance correction requests (ATT-12): fix a day's clock events with new records, never edits.
 * A tenant table with forced RLS (`tenant_isolation`); never deleted. Approval goes through the
 * engine (`approval_instance_id`); corrections applied by HR have none. At most one pending
 * correction per employee and day (partial unique index). `day_summary` keeps the day before and
 * after: as previewed at submission, replaced by the real ones when applied.
 */
export const attendanceCorrections = pgTable(
  'attendance_corrections',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    /** The attendance day to correct. */
    localDate: date({ mode: 'string' }).notNull(),
    /** The day's attendance timezone. */
    timezone: text().$type<Timezone>().notNull(),
    changes: jsonb().$type<StoredCorrectionChange[]>().notNull(),
    reason: text().notNull(),
    attachmentFileId: uuid().references(() => files.id),
    status: text().$type<AttendanceCorrectionStatus>().notNull().default('pending'),
    origin: text().$type<AttendanceCorrectionOrigin>().notNull().default('self'),
    approvalInstanceId: uuid(),
    daySummary: jsonb().$type<{
      readonly before: CorrectionDaySummary;
      readonly after: CorrectionDaySummary;
    }>(),
    decidedAt: timestamptz(),
    /** Who approved or rejected it (the final approver, or the HR user who applied it). */
    decidedBy: uuid().references(() => users.id),
    /** The rejection reason, or the HR note. */
    decisionNote: text(),
    appliedAt: timestamptz(),
    cancelledAt: timestamptz(),
    idempotencyKey: text().notNull(),
    requestHash: bytea().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('attendance_corrections_company_id_id_key').on(t.companyId, t.id),
    unique('attendance_corrections_idempotency_key').on(
      t.companyId,
      t.employeeId,
      t.idempotencyKey,
    ),
    uniqueIndex('attendance_corrections_pending_key')
      .on(t.companyId, t.employeeId, t.localDate)
      .where(sql`${t.status} = 'pending'`),
    index('attendance_corrections_company_status_date_idx').on(t.companyId, t.status, t.localDate),
    index('attendance_corrections_company_employee_date_idx').on(
      t.companyId,
      t.employeeId,
      t.localDate,
    ),
    foreignKey({
      name: 'attendance_corrections_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'attendance_corrections_instance_fk',
      columns: [t.companyId, t.approvalInstanceId],
      foreignColumns: [approvalInstances.companyId, approvalInstances.id],
    }),
    check(
      'attendance_corrections_timezone',
      sql`${t.timezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
    check(
      'attendance_corrections_changes',
      sql`jsonb_typeof(${t.changes}) = 'array' and jsonb_array_length(${t.changes}) between 1 and 6`,
    ),
    check('attendance_corrections_reason_length', sql`char_length(${t.reason}) between 10 and 500`),
    check(
      'attendance_corrections_status',
      sql`${t.status} in ('pending', 'approved', 'rejected', 'cancelled')`,
    ),
    check('attendance_corrections_origin', sql`${t.origin} in ('self', 'hr')`),
    check(
      'attendance_corrections_hr_without_instance',
      sql`${t.origin} = 'self' or ${t.approvalInstanceId} is null`,
    ),
    check(
      'attendance_corrections_idempotency_key_length',
      sql`char_length(${t.idempotencyKey}) between 1 and 128`,
    ),
  ],
);

export type AttendanceCorrectionRow = typeof attendanceCorrections.$inferSelect;

/** The device of a clock event, from the IAM-04 user-agent parser. No fingerprinting. */
export interface AttendanceEventDevice {
  readonly label: string | null;
  readonly kind: 'desktop' | 'mobile' | 'tablet' | 'unknown';
}

/**
 * Clock events (ATT-04): append-only. A tenant table: forced RLS with `tenant_isolation`. `erp_app`
 * may not delete rows, and may update only the columns that anonymization and geocoding (ATT-05)
 * change, so a clock event cannot be rewritten; corrections come as new records (ATT-12).
 */
export const attendanceEvents = pgTable(
  'attendance_events',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    kind: text().$type<ClockEventKind>().notNull(),
    /** Server time for online events (authoritative). */
    occurredAt: timestamptz().notNull(),
    /** What the device reported, for reference. */
    deviceTime: timestamptz(),
    /** The attendance day: a clock-out belongs to the day of the clock-in it closes. */
    localDate: date({ mode: 'string' }).notNull(),
    /** The attendance timezone used. */
    timezone: text().$type<Timezone>().notNull(),
    latitude: numeric({ precision: 9, scale: 6, mode: 'number' }),
    longitude: numeric({ precision: 9, scale: 6, mode: 'number' }),
    accuracyM: integer(),
    /** The nearest active work location at the time. */
    nearestLocationId: uuid(),
    distanceM: integer(),
    withinLocation: boolean(),
    flags: text().array().$type<AttendanceEventFlag[]>().notNull().default(sql`'{}'`),
    source: text().$type<AttendanceEventSource>().notNull().default('online'),
    note: text(),
    device: jsonb().$type<AttendanceEventDevice>(),
    /** Filled by ATT-05. */
    address: text(),
    addressResolvedAt: timestamptz(),
    idempotencyKey: text().notNull(),
    /** SHA-256 of the request payload, to tell a replay from a reused key. */
    requestHash: bytea().notNull(),
    /** Set by the retention job. */
    anonymizedAt: timestamptz(),
    /** ATT-12: the correction that added the event (`source = correction`). */
    correctionId: uuid(),
    createdBy: uuid().references(() => users.id),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('attendance_events_company_id_id_key').on(t.companyId, t.id),
    foreignKey({
      name: 'attendance_events_correction_fk',
      columns: [t.companyId, t.correctionId],
      foreignColumns: [attendanceCorrections.companyId, attendanceCorrections.id],
    }),
    unique('attendance_events_idempotency_key').on(t.companyId, t.employeeId, t.idempotencyKey),
    foreignKey({
      name: 'attendance_events_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'attendance_events_nearest_location_fk',
      columns: [t.companyId, t.nearestLocationId],
      foreignColumns: [workLocations.companyId, workLocations.id],
    }),
    index('attendance_events_company_employee_occurred_idx').on(
      t.companyId,
      t.employeeId,
      t.occurredAt,
    ),
    index('attendance_events_company_local_date_idx').on(t.companyId, t.localDate),
    index('attendance_events_company_unanonymized_idx')
      .on(t.companyId, t.occurredAt)
      .where(sql`${t.anonymizedAt} is null`),
    check('attendance_events_kind', sql`${t.kind} in ('in', 'out')`),
    check(
      'attendance_events_timezone',
      sql`${t.timezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
    check(
      'attendance_events_flags',
      sql`${t.flags} <@ '{outside_location,low_accuracy,no_location,offline,manual,correction}'::text[]`,
    ),
    check(
      'attendance_events_source',
      sql`${t.source} in ('online', 'offline', 'native', 'hr', 'correction')`,
    ),
    check('attendance_events_coordinates', sql`(${t.latitude} is null) = (${t.longitude} is null)`),
    check('attendance_events_latitude', sql`${t.latitude} between -90 and 90`),
    check('attendance_events_longitude', sql`${t.longitude} between -180 and 180`),
    check('attendance_events_accuracy', sql`${t.accuracyM} >= 0`),
    check('attendance_events_distance', sql`${t.distanceM} >= 0`),
    check('attendance_events_note_length', sql`char_length(${t.note}) <= 500`),
    check(
      'attendance_events_idempotency_key_length',
      sql`char_length(${t.idempotencyKey}) between 1 and 128`,
    ),
  ],
);

export type AttendanceEventRow = typeof attendanceEvents.$inferSelect;

/**
 * Voided clock events (ATT-12): append-only. A tenant table with forced RLS (`tenant_isolation`);
 * `erp_app` may only read and insert. An event is voided at most once (unique per company), by the
 * correction that replaced or removed it; the event itself stays in `attendance_events`.
 */
export const attendanceEventVoids = pgTable(
  'attendance_event_voids',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    eventId: uuid().notNull(),
    correctionId: uuid().notNull(),
    reason: text().notNull(),
    createdBy: uuid().references(() => users.id),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('attendance_event_voids_company_event_key').on(t.companyId, t.eventId),
    index('attendance_event_voids_company_correction_idx').on(t.companyId, t.correctionId),
    foreignKey({
      name: 'attendance_event_voids_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'attendance_event_voids_event_fk',
      columns: [t.companyId, t.eventId],
      foreignColumns: [attendanceEvents.companyId, attendanceEvents.id],
    }),
    foreignKey({
      name: 'attendance_event_voids_correction_fk',
      columns: [t.companyId, t.correctionId],
      foreignColumns: [attendanceCorrections.companyId, attendanceCorrections.id],
    }),
    check('attendance_event_voids_reason_length', sql`char_length(${t.reason}) between 1 and 500`),
  ],
);

export type AttendanceEventVoidRow = typeof attendanceEventVoids.$inferSelect;

/**
 * The view `attendance_events_active` (ATT-12): `attendance_events` without the voided ones,
 * created `WITH (security_invoker = true)` in the hand-written migration, so RLS applies to the
 * reader. Every reader of clock events for rules and computations uses it (the open clock-in, the
 * alternation and daily-limit checks, ATT-07, the clock-out reminder, the team map); the day
 * details and the events report read `attendance_events` and mark the voided ones.
 */
export const attendanceEventsActive = pgView('attendance_events_active', {
  id: uuid().notNull(),
  companyId: uuid().notNull(),
  employeeId: uuid().notNull(),
  kind: text().$type<ClockEventKind>().notNull(),
  occurredAt: timestamptz().notNull(),
  deviceTime: timestamptz(),
  localDate: date({ mode: 'string' }).notNull(),
  timezone: text().$type<Timezone>().notNull(),
  latitude: numeric({ precision: 9, scale: 6, mode: 'number' }),
  longitude: numeric({ precision: 9, scale: 6, mode: 'number' }),
  accuracyM: integer(),
  nearestLocationId: uuid(),
  distanceM: integer(),
  withinLocation: boolean(),
  flags: text().array().$type<AttendanceEventFlag[]>().notNull(),
  source: text().$type<AttendanceEventSource>().notNull(),
  note: text(),
  device: jsonb().$type<AttendanceEventDevice>(),
  address: text(),
  addressResolvedAt: timestamptz(),
  idempotencyKey: text().notNull(),
  requestHash: bytea().notNull(),
  anonymizedAt: timestamptz(),
  correctionId: uuid(),
  createdBy: uuid(),
  createdAt: timestamptz().notNull(),
}).existing();

export const ATTENDANCE_DAY_STATUSES = [
  'pending',
  'open',
  'present',
  'incomplete',
  'absent',
  'holiday',
  'day_off',
  'on_leave',
] as const;
export type AttendanceDayStatus = (typeof ATTENDANCE_DAY_STATUSES)[number];

/** The flags of a day: its events' flags, plus `clocked_on_leave` (ATT-13). */
export const ATTENDANCE_DAY_FLAGS = [...ATTENDANCE_EVENT_FLAGS, 'clocked_on_leave'] as const;
export type AttendanceDayFlag = (typeof ATTENDANCE_DAY_FLAGS)[number];

/** How much of a day an approved leave takes (ATT-13): the whole day, the morning or the afternoon. */
export const ATTENDANCE_LEAVE_PORTIONS = ['full', 'first_half', 'second_half'] as const;
export type AttendanceLeavePortion = (typeof ATTENDANCE_LEAVE_PORTIONS)[number];

/** The schedule a day was first computed with (ATT-07): editing a schedule never rewrites it. */
export interface ScheduleSnapshot {
  readonly type: ScheduleType;
  readonly day: {
    readonly working: boolean;
    readonly start: string | null;
    readonly end: string | null;
    readonly requiredMinutes: number | null;
    readonly latestStart: string | null;
  };
  readonly breakMinutes: number;
  readonly lateGraceMinutes: number;
  readonly earlyOutGraceMinutes: number;
}

/**
 * Daily attendance (ATT-07): one derived row per employee and attendance day. A tenant table with
 * forced RLS (`tenant_isolation`). Recomputation replaces rows and deletes those outside the
 * employment; rows hold no coordinates and are kept without limit. ATT-13 adds the approved leave
 * of the day (`leave_request_id`, `leave_portion`); there is no foreign key to `leave_requests`,
 * because attendance never depends on leave (ADR 0010).
 */
export const attendanceDays = pgTable(
  'attendance_days',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    localDate: date({ mode: 'string' }).notNull(),
    timezone: text().$type<Timezone>().notNull(),
    expected: boolean().notNull(),
    scheduleId: uuid(),
    scheduleSnapshot: jsonb().$type<ScheduleSnapshot>(),
    holidayId: uuid().references(() => holidays.id),
    status: text().$type<AttendanceDayStatus>().notNull(),
    firstInAt: timestamptz(),
    lastOutAt: timestamptz(),
    presenceMinutes: integer().notNull().default(0),
    workedMinutes: integer().notNull().default(0),
    lateMinutes: integer().notNull().default(0),
    earlyOutMinutes: integer().notNull().default(0),
    shortMinutes: integer().notNull().default(0),
    eventCount: integer().notNull().default(0),
    flags: text().array().$type<AttendanceDayFlag[]>().notNull().default(sql`'{}'`),
    computedAt: timestamptz().notNull().defaultNow(),
    /** ATT-11: when the clock-out reminder was sent (at most one per day); kept on recomputation. */
    clockOutRemindedAt: timestamptz(),
    /** ATT-13: the approved leave request covering the day, if any. */
    leaveRequestId: uuid(),
    /** ATT-13: `full`, `first_half` or `second_half`; set together with `leave_request_id`. */
    leavePortion: text().$type<AttendanceLeavePortion>(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('attendance_days_company_id_id_key').on(t.companyId, t.id),
    unique('attendance_days_employee_date_key').on(t.companyId, t.employeeId, t.localDate),
    index('attendance_days_company_date_status_idx').on(t.companyId, t.localDate, t.status),
    foreignKey({
      name: 'attendance_days_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'attendance_days_schedule_fk',
      columns: [t.companyId, t.scheduleId],
      foreignColumns: [workSchedules.companyId, workSchedules.id],
    }),
    check(
      'attendance_days_status',
      sql`${t.status} in ('pending', 'open', 'present', 'incomplete', 'absent', 'holiday', 'day_off', 'on_leave')`,
    ),
    check(
      'attendance_days_timezone',
      sql`${t.timezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
    check(
      'attendance_days_minutes',
      sql`${t.presenceMinutes} >= 0 and ${t.workedMinutes} >= 0 and ${t.lateMinutes} >= 0 and ${t.earlyOutMinutes} >= 0 and ${t.shortMinutes} >= 0 and ${t.eventCount} >= 0`,
    ),
    check(
      'attendance_days_flags',
      sql`${t.flags} <@ '{outside_location,low_accuracy,no_location,offline,manual,correction,clocked_on_leave}'::text[]`,
    ),
    check(
      'attendance_days_leave_portion',
      sql`${t.leavePortion} in ('full', 'first_half', 'second_half')`,
    ),
    check(
      'attendance_days_leave',
      sql`(${t.leaveRequestId} is null) = (${t.leavePortion} is null)`,
    ),
  ],
);

export type AttendanceDayRow = typeof attendanceDays.$inferSelect;

/**
 * Reverse geocoding results per company (ATT-05): one address per 4-decimal coordinate key (about
 * 11 m), so a place is looked up once. A tenant table with forced RLS (`tenant_isolation`): one
 * company's places never show up in another's. Rows older than 90 days are deleted by the sweep.
 */
export const geocodeCache = pgTable(
  'geocode_cache',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    latKey: numeric({ precision: 7, scale: 4, mode: 'number' }).notNull(),
    lngKey: numeric({ precision: 7, scale: 4, mode: 'number' }).notNull(),
    /** Null when the provider knows no place there. */
    address: text(),
    provider: text().notNull(),
    resolvedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    unique('geocode_cache_company_key').on(t.companyId, t.latKey, t.lngKey),
    index('geocode_cache_company_resolved_idx').on(t.companyId, t.resolvedAt),
    check('geocode_cache_lat_key', sql`${t.latKey} between -90 and 90`),
    check('geocode_cache_lng_key', sql`${t.lngKey} between -180 and 180`),
    check('geocode_cache_provider', sql`${t.provider} in ('geoapify', 'nominatim')`),
  ],
);

export type GeocodeCacheRow = typeof geocodeCache.$inferSelect;

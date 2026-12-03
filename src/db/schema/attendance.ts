import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
import { companies } from './org';
import { employees, type WorkArrangement } from './people';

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
      'attendance_policies_offline_max_age_hours',
      sql`${t.offlineMaxAgeHours} between 1 and 168`,
    ),
    check(
      'attendance_policies_location_retention_days',
      sql`${t.locationRetentionDays} between 90 and 1825`,
    ),
  ],
);

export type AttendancePolicyRow = typeof attendancePolicies.$inferSelect;

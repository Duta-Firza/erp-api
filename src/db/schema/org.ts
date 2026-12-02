import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  type PgTableExtraConfigValue,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { type Locale, type Timezone, timestamptz } from './columns';
import { users } from './iam';
import { employees } from './people';

export const COMPANY_STATUSES = ['active', 'archived'] as const;
export type CompanyStatus = (typeof COMPANY_STATUSES)[number];

/** A tenant of the ERP. The table itself is group-scoped (no `company_id`, no RLS). */
export const companies = pgTable(
  'companies',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    /** Upper case, immutable after creation. Lower case in URLs. */
    code: text().notNull().unique(),
    legalName: text().notNull(),
    displayName: text().notNull(),
    parentCompanyId: uuid().references((): AnyPgColumn => companies.id),
    logoFileId: uuid(),
    brandColor: text(),
    defaultTimezone: text().$type<Timezone>().notNull(),
    address: text(),
    /** NPWP: 15 or 16 digits, without dots or dashes. */
    taxId: text(),
    status: text().$type<CompanyStatus>().notNull().default('active'),
    archivedAt: timestamptz(),
    archivedBy: uuid().references(() => users.id),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    uniqueIndex('companies_tax_id_key').on(t.taxId).where(sql`${t.taxId} is not null`),
    index('companies_parent_company_id_idx').on(t.parentCompanyId),
    index('companies_status_idx').on(t.status),
    check('companies_code_format', sql`${t.code} ~ '^[A-Z][A-Z0-9]{1,9}$'`),
    check('companies_legal_name_length', sql`char_length(${t.legalName}) between 2 and 200`),
    check('companies_display_name_length', sql`char_length(${t.displayName}) between 2 and 60`),
    check('companies_not_own_parent', sql`${t.parentCompanyId} <> ${t.id}`),
    check('companies_brand_color_format', sql`${t.brandColor} ~ '^#[0-9A-F]{6}$'`),
    check(
      'companies_default_timezone',
      sql`${t.defaultTimezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
    check('companies_address_length', sql`char_length(${t.address}) <= 500`),
    check('companies_tax_id_format', sql`${t.taxId} ~ '^[0-9]{15,16}$'`),
    check('companies_status', sql`${t.status} in ('active', 'archived')`),
    check(
      'companies_archived_consistency',
      sql`(${t.status} = 'archived') = (${t.archivedAt} is not null)`,
    ),
  ],
);

export type CompanyRow = typeof companies.$inferSelect;

/** The group profile and defaults (ORG-01). Group-scoped, exactly one row (`id = 1`). */
export const groupSettings = pgTable(
  'group_settings',
  {
    id: smallint().primaryKey().default(1),
    name: text().notNull().default('Duta Firza Group'),
    /** Set once file storage (PLT-02) exists. */
    logoFileId: uuid(),
    defaultTimezone: text().$type<Timezone>().notNull().default('Asia/Jakarta'),
    defaultLocale: text().$type<Locale>().notNull().default('id'),
    updatedAt: timestamptz().notNull().defaultNow(),
    /** Null when set by a migration or the CLI. */
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    check('group_settings_singleton', sql`${t.id} = 1`),
    check('group_settings_name_length', sql`char_length(${t.name}) between 2 and 100`),
    check(
      'group_settings_default_timezone',
      sql`${t.defaultTimezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
    check('group_settings_default_locale', sql`${t.defaultLocale} in ('id', 'en')`),
  ],
);

export type GroupSettingsRow = typeof groupSettings.$inferSelect;

/** ISO weekdays: 1 = Monday ... 7 = Sunday. */
export const ISO_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export type IsoWeekday = (typeof ISO_WEEKDAYS)[number];

/** Monday to Friday: the work week of a new company (ORG-07). */
export const DEFAULT_WORK_WEEK: readonly IsoWeekday[] = [1, 2, 3, 4, 5];

/**
 * Per-company options (ORG-07). A tenant table keyed by the company: forced RLS with the tenant
 * policy. The row is created together with the company (ORG-02). The company timezone lives on
 * `companies.default_timezone` (one source of truth).
 */
export const companySettings = pgTable(
  'company_settings',
  {
    companyId: uuid()
      .primaryKey()
      .references(() => companies.id),
    /** ISO weekdays, sorted and distinct, at least one. */
    workWeek: smallint().array().$type<IsoWeekday[]>().notNull().default(sql`'{1,2,3,4,5}'`),
    /** The locale of accounts created later in this company. */
    defaultLocale: text().$type<Locale>().notNull().default('id'),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
    /** Null when set by a migration, the CLI or the company's creation. */
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    check(
      'company_settings_work_week',
      sql`cardinality(${t.workWeek}) between 1 and 7 and ${t.workWeek} <@ '{1,2,3,4,5,6,7}'::smallint[]`,
    ),
    check('company_settings_default_locale', sql`${t.defaultLocale} in ('id', 'en')`),
  ],
);

export type CompanySettingsRow = typeof companySettings.$inferSelect;

/** Codes of company structure records (work locations, departments, positions). */
export const STRUCTURE_CODE_PATTERN = /^[A-Z0-9-]{2,20}$/;

/**
 * A company's offices and sites (ORG-04), matched by attendance (ATT-04). A tenant table: forced RLS
 * with the tenant policy. Archived with `archived_at`, never deleted. Other tables reference it
 * with the composite key `(company_id, id)`.
 */
export const workLocations = pgTable(
  'work_locations',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    name: text().notNull(),
    /** Upper case, unique per company (archived ones included). */
    code: text().notNull(),
    address: text(),
    latitude: numeric({ precision: 9, scale: 6, mode: 'number' }).notNull(),
    longitude: numeric({ precision: 9, scale: 6, mode: 'number' }).notNull(),
    /** Matching radius in metres, 25 to 2000. */
    radiusM: integer().notNull().default(100),
    /** Drives the local date of clock-ins that match the location (ATT-04). */
    timezone: text().$type<Timezone>().notNull(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('work_locations_company_id_id_key').on(t.companyId, t.id),
    unique('work_locations_company_code_key').on(t.companyId, t.code),
    index('work_locations_company_name_idx').on(t.companyId, t.name, t.id),
    check('work_locations_name_length', sql`char_length(${t.name}) between 2 and 100`),
    check('work_locations_code_format', sql`${t.code} ~ '^[A-Z0-9-]{2,20}$'`),
    check('work_locations_address_length', sql`char_length(${t.address}) <= 500`),
    check('work_locations_latitude', sql`${t.latitude} between -90 and 90`),
    check('work_locations_longitude', sql`${t.longitude} between -180 and 180`),
    check('work_locations_radius', sql`${t.radiusM} between 25 and 2000`),
    check(
      'work_locations_timezone',
      sql`${t.timezone} in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')`,
    ),
  ],
);

export type WorkLocationRow = typeof workLocations.$inferSelect;

/**
 * A company's department tree (ORG-05). A tenant table: forced RLS with the tenant policy. The
 * parent is a department of the same company (composite foreign key), with no cycles (checked by
 * the service). Archived with `archived_at`, never deleted.
 */
export const departments = pgTable(
  'departments',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    name: text().notNull(),
    /** Upper case, unique per company (archived ones included). */
    code: text().notNull(),
    parentId: uuid(),
    /** Informational (ORG-05): an active employee of the company. Cleared when they leave. */
    headEmployeeId: uuid(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('departments_company_id_id_key').on(t.companyId, t.id),
    foreignKey({
      name: 'departments_head_employee_fk',
      columns: [t.companyId, t.headEmployeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    index('departments_company_head_idx').on(t.companyId, t.headEmployeeId),
    unique('departments_company_code_key').on(t.companyId, t.code),
    foreignKey({
      name: 'departments_parent_fk',
      columns: [t.companyId, t.parentId],
      foreignColumns: [t.companyId, t.id],
    }),
    index('departments_company_parent_idx').on(t.companyId, t.parentId),
    check('departments_name_length', sql`char_length(${t.name}) between 2 and 100`),
    check('departments_code_format', sql`${t.code} ~ '^[A-Z0-9-]{2,20}$'`),
    check('departments_not_own_parent', sql`${t.parentId} <> ${t.id}`),
  ],
);

export type DepartmentRow = typeof departments.$inferSelect;

/**
 * Seniority levels (ORG-06). A tenant table: forced RLS with the tenant policy. `rank` 1 to 99, higher
 * meaning more senior; the name is unique per company (any letter case). Archived, never deleted.
 */
export const jobLevels = pgTable(
  'job_levels',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    name: text().notNull(),
    rank: smallint().notNull(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('job_levels_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('job_levels_company_name_key').on(t.companyId, sql`lower(${t.name})`),
    index('job_levels_company_rank_idx').on(t.companyId, t.rank),
    check('job_levels_name_length', sql`char_length(${t.name}) between 2 and 100`),
    check('job_levels_rank', sql`${t.rank} between 1 and 99`),
  ],
);

export type JobLevelRow = typeof jobLevels.$inferSelect;

/**
 * Job titles (ORG-06). A tenant table: forced RLS with the tenant policy. The department and job
 * level are optional and belong to the same company (composite foreign keys). Archived, never
 * deleted.
 */
export const positions = pgTable(
  'positions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    title: text().notNull(),
    /** Upper case, unique per company (archived ones included). */
    code: text().notNull(),
    departmentId: uuid(),
    jobLevelId: uuid(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('positions_company_id_id_key').on(t.companyId, t.id),
    unique('positions_company_code_key').on(t.companyId, t.code),
    foreignKey({
      name: 'positions_department_fk',
      columns: [t.companyId, t.departmentId],
      foreignColumns: [departments.companyId, departments.id],
    }),
    foreignKey({
      name: 'positions_job_level_fk',
      columns: [t.companyId, t.jobLevelId],
      foreignColumns: [jobLevels.companyId, jobLevels.id],
    }),
    index('positions_company_title_idx').on(t.companyId, t.title, t.id),
    index('positions_company_department_idx').on(t.companyId, t.departmentId),
    index('positions_company_job_level_idx').on(t.companyId, t.jobLevelId),
    check('positions_title_length', sql`char_length(${t.title}) between 2 and 100`),
    check('positions_code_format', sql`${t.code} ~ '^[A-Z0-9-]{2,20}$'`),
  ],
);

export type PositionRow = typeof positions.$inferSelect;

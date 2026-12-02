import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  index,
  pgTable,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { type Locale, type Timezone, timestamptz } from './columns';
import { users } from './iam';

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

import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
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
    defaultTimezone: text().notNull(),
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

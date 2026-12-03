import { sql } from 'drizzle-orm';
import { check, date, index, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
import { companies } from './org';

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

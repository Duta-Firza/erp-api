import { sql } from 'drizzle-orm';
import { check, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { citext, timestamptz } from './columns';

export const USER_STATUSES = ['active', 'disabled'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/** One real person with one login, global across the group (group-scoped: no RLS). */
export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    email: citext().notNull().unique(),
    /** argon2id PHC string. Null until a password is set. */
    passwordHash: text(),
    fullName: text().notNull(),
    phone: text(),
    avatarFileId: uuid(),
    locale: text().notNull().default('id'),
    status: text().$type<UserStatus>().notNull().default('active'),
    lastLoginAt: timestamptz(),
    passwordChangedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    check('users_email_trimmed', sql`${t.email} = btrim(${t.email}) and ${t.email} like '_%@_%'`),
    check('users_full_name_length', sql`char_length(${t.fullName}) between 2 and 120`),
    check('users_phone_e164', sql`${t.phone} ~ '^\\+[1-9][0-9]{6,14}$'`),
    check('users_locale', sql`${t.locale} in ('id', 'en')`),
    check('users_status', sql`${t.status} in ('active', 'disabled')`),
  ],
);

export type UserRow = typeof users.$inferSelect;

import { sql } from 'drizzle-orm';
import { check, index, inet, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { bytea, citext, type Locale, timestamptz } from './columns';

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
    locale: text().$type<Locale>().notNull().default('id'),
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

export const SESSION_REVOKED_REASONS = [
  'logout',
  'password_reset',
  'user_disabled',
  'revoked_by_user',
  'revoked_by_admin',
] as const;
export type SessionRevokedReason = (typeof SESSION_REVOKED_REASONS)[number];

/** One signed-in device (IAM-01). Group-scoped. The token itself is never stored, only its hash. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** SHA-256 of the 256-bit random token. */
    tokenHash: bytea().notNull().unique('sessions_token_hash_key'),
    userAgent: text(),
    ip: inet(),
    createdAt: timestamptz().notNull().defaultNow(),
    lastSeenAt: timestamptz().notNull().defaultNow(),
    /** Sliding: min(last activity + idle timeout, absolute_expires_at). */
    expiresAt: timestamptz().notNull(),
    /** created_at + maximum lifetime. */
    absoluteExpiresAt: timestamptz().notNull(),
    revokedAt: timestamptz(),
    revokedReason: text().$type<SessionRevokedReason>(),
  },
  (t) => [
    index('sessions_user_id_idx').on(t.userId),
    check('sessions_token_hash_length', sql`octet_length(${t.tokenHash}) = 32`),
    check('sessions_user_agent_length', sql`char_length(${t.userAgent}) <= 500`),
    check('sessions_expiry_order', sql`${t.expiresAt} <= ${t.absoluteExpiresAt}`),
    check(
      'sessions_revoked_reason',
      sql`${t.revokedReason} in ('logout', 'password_reset', 'user_disabled', 'revoked_by_user', 'revoked_by_admin')`,
    ),
    check(
      'sessions_revoked_consistency',
      sql`(${t.revokedAt} is null) = (${t.revokedReason} is null)`,
    ),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;

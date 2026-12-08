import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  inet,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, citext, type Locale, timestamptz } from './columns';
import { companies } from './org';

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
    /** The profile photo, a shared `avatar` file (PLT-02, PPL-05). */
    avatarFileId: uuid(),
    locale: text().$type<Locale>().notNull().default('id'),
    status: text().$type<UserStatus>().notNull().default('active'),
    lastLoginAt: timestamptz(),
    passwordChangedAt: timestamptz(),
    /**
     * Active employments across all companies (PPL-01), kept by a trigger on `employees`. Lets one
     * company's HR apply the person-data edit rule without reading other companies' rows.
     */
    activeEmploymentCount: integer().notNull().default(0),
    /** Whether the employee directory (PPL-03) shows the phone. Set by the person (PPL-05). */
    showPhoneInDirectory: boolean().notNull().default(false),
    /**
     * The company `/` opens on a device without a last-used company (PPL-02). It refers to a
     * company but holds no tenant data, so `users` stays group-scoped. Cleared by `GET /me` once the
     * user can no longer open it.
     */
    // Typed callback: `companies` refers back to `users`, so inference would be circular.
    defaultCompanyId: uuid().references((): AnyPgColumn => companies.id),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index('users_default_company_id_idx').on(t.defaultCompanyId),
    check('users_active_employment_count', sql`${t.activeEmploymentCount} >= 0`),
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
  /** OPS-05: the user's other sessions when 2FA is turned on. */
  'mfa_enabled',
  /** OPS-05: every session of a user whose 2FA a Group Super Admin or the CLI reset. */
  'mfa_reset',
] as const;
export type SessionRevokedReason = (typeof SESSION_REVOKED_REASONS)[number];

/** How a session passed its second factor (OPS-05). */
export const SESSION_MFA_METHODS = ['totp', 'recovery_code', 'setup'] as const;
export type SessionMfaMethod = (typeof SESSION_MFA_METHODS)[number];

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
    /**
     * When this session passed a second factor (OPS-05): a code at sign-in, or the confirmation
     * code of a setup made in it. Null for sessions created with a password alone.
     */
    mfaVerifiedAt: timestamptz(),
    mfaMethod: text().$type<SessionMfaMethod>(),
  },
  (t) => [
    index('sessions_user_id_idx').on(t.userId),
    check('sessions_token_hash_length', sql`octet_length(${t.tokenHash}) = 32`),
    check('sessions_user_agent_length', sql`char_length(${t.userAgent}) <= 500`),
    check('sessions_expiry_order', sql`${t.expiresAt} <= ${t.absoluteExpiresAt}`),
    check(
      'sessions_revoked_reason',
      sql`${t.revokedReason} in ('logout', 'password_reset', 'user_disabled', 'revoked_by_user', 'revoked_by_admin', 'mfa_enabled', 'mfa_reset')`,
    ),
    check(
      'sessions_revoked_consistency',
      sql`(${t.revokedAt} is null) = (${t.revokedReason} is null)`,
    ),
    check('sessions_mfa_method', sql`${t.mfaMethod} in ('totp', 'recovery_code', 'setup')`),
    check('sessions_mfa_consistency', sql`(${t.mfaVerifiedAt} is null) = (${t.mfaMethod} is null)`),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;

export const USER_MFA_STATUSES = ['pending', 'active'] as const;
export type UserMfaStatus = (typeof USER_MFA_STATUSES)[number];

/**
 * TOTP two-factor authentication (OPS-05, ADR 0016): one row per user with TOTP set up (`active`)
 * or being set up (`pending`). Group-scoped, no RLS. The secret is sealed with AES-256-GCM
 * (`MFA_ENCRYPTION_KEY`, the user ID as additional authenticated data): 12-byte IV, the ciphertext
 * of the 20-byte secret, the 16-byte tag.
 */
export const userMfa = pgTable(
  'user_mfa',
  {
    userId: uuid()
      .primaryKey()
      .references(() => users.id),
    status: text().$type<UserMfaStatus>().notNull(),
    secretEncrypted: bytea().notNull(),
    /** The first 8 hex characters of SHA-256 of the key that sealed the secret (rotation). */
    keyId: text().notNull(),
    /** Set while `pending`: 15 minutes after the setup started. */
    pendingExpiresAt: timestamptz(),
    /** Wrong codes on a pending setup. After 5 the setup must start again. */
    confirmAttempts: smallint().notNull().default(0),
    /** The last accepted TOTP time step: a code whose step is not greater is refused (replay). */
    lastUsedStep: bigint({ mode: 'number' }),
    enabledAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    check('user_mfa_status', sql`${t.status} in ('pending', 'active')`),
    check(
      'user_mfa_pending_consistency',
      sql`(${t.status} = 'pending') = (${t.pendingExpiresAt} is not null)`,
    ),
    check(
      'user_mfa_enabled_consistency',
      sql`(${t.status} = 'active') = (${t.enabledAt} is not null)`,
    ),
    check('user_mfa_secret_length', sql`octet_length(${t.secretEncrypted}) = 48`),
    check('user_mfa_key_id', sql`${t.keyId} ~ '^[0-9a-f]{8}$'`),
    check('user_mfa_confirm_attempts', sql`${t.confirmAttempts} between 0 and 5`),
    check('user_mfa_last_used_step', sql`${t.lastUsedStep} >= 0`),
  ],
);

export type UserMfaRow = typeof userMfa.$inferSelect;

/**
 * One-time recovery codes (OPS-05): ten per set, stored only as argon2id hashes of the normalized
 * code. Regenerating deletes the earlier set; turning 2FA off or an admin reset deletes them all.
 */
export const userRecoveryCodes = pgTable(
  'user_recovery_codes',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** argon2id PHC string, with the password parameters. */
    codeHash: text().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    /** Set once, atomically (`WHERE used_at IS NULL`). */
    usedAt: timestamptz(),
  },
  (t) => [index('user_recovery_codes_user_id_idx').on(t.userId)],
);

export type UserRecoveryCodeRow = typeof userRecoveryCodes.$inferSelect;

/** Permission catalog, synced from `src/iam/access/permission-catalog.ts` (IAM-05). Group-scoped. */
export const permissions = pgTable(
  'permissions',
  {
    /** `<module>.<resource>.<action>` */
    code: text().primaryKey(),
    module: text().notNull(),
    /** `group`: only group roles grant it. `company`: evaluated against the active company. */
    scope: text().$type<'group' | 'company'>().notNull(),
    description: text().notNull(),
    /** Set when the code disappears from the catalog. Never deleted. */
    deprecatedAt: timestamptz(),
  },
  (t) => [
    check(
      'permissions_code_format',
      sql`${t.code} ~ '^[a-z][a-z_]*[.][a-z][a-z_]*[.][a-z][a-z_]*$'`,
    ),
    check(
      'permissions_module',
      sql`${t.module} in ('iam', 'org', 'people', 'platform', 'attendance', 'approvals', 'leave')`,
    ),
    check('permissions_scope', sql`${t.scope} in ('group', 'company')`),
  ],
);

/** Roles (IAM-05). The MVP has system roles only, synced from code. Group-scoped. */
export const roles = pgTable(
  'roles',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    code: text().notNull().unique('roles_code_key'),
    scope: text().$type<'group' | 'company'>().notNull(),
    isSystem: boolean().notNull().default(true),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    check('roles_code_format', sql`${t.code} ~ '^[a-z][a-z_]*$'`),
    check('roles_scope', sql`${t.scope} in ('group', 'company')`),
  ],
);

/** Which permissions each role grants, synced from code. The super admin wildcard has no rows. */
export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: uuid()
      .notNull()
      .references(() => roles.id),
    permissionCode: text()
      .notNull()
      .references(() => permissions.code),
  },
  (t) => [
    primaryKey({ name: 'role_permissions_pkey', columns: [t.roleId, t.permissionCode] }),
    index('role_permissions_permission_code_idx').on(t.permissionCode),
  ],
);

/** Group-scope role assignments (IAM-05). Group-scoped. */
export const groupRoleAssignments = pgTable(
  'group_role_assignments',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** Must be a group-scope role (checked by the service). */
    roleId: uuid()
      .notNull()
      .references(() => roles.id),
    createdAt: timestamptz().notNull().defaultNow(),
    /** Null when assigned by the CLI. */
    createdBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('group_role_assignments_user_role_key').on(t.userId, t.roleId),
    index('group_role_assignments_role_id_idx').on(t.roleId),
  ],
);

export type PermissionRow = typeof permissions.$inferSelect;
export type RoleRow = typeof roles.$inferSelect;
export type GroupRoleAssignmentRow = typeof groupRoleAssignments.$inferSelect;

/**
 * Company-scope role assignments (IAM-05). A tenant table: forced RLS with the tenant policy and the
 * read-only self policy (ADR 0009), so `/me` can list a user's roles across companies.
 */
export const companyRoleAssignments = pgTable(
  'company_role_assignments',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** A company-scope role other than the implicit `employee` (checked by the service). */
    roleId: uuid()
      .notNull()
      .references(() => roles.id),
    createdAt: timestamptz().notNull().defaultNow(),
    /** Null when assigned by the CLI. */
    createdBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('company_role_assignments_company_user_role_key').on(t.companyId, t.userId, t.roleId),
    index('company_role_assignments_company_role_idx').on(t.companyId, t.roleId),
    index('company_role_assignments_user_id_idx').on(t.userId),
  ],
);

export type CompanyRoleAssignmentRow = typeof companyRoleAssignments.$inferSelect;

export const USER_TOKEN_PURPOSES = ['password_reset', 'activation'] as const;
export type UserTokenPurpose = (typeof USER_TOKEN_PURPOSES)[number];

/**
 * Single-use account tokens sent by email (IAM-02 password reset, IAM-03 activation). Group-scoped,
 * no RLS. Only the SHA-256 of the 256-bit random token is stored. Issuing a token revokes the user's
 * earlier unused tokens of the same purpose.
 */
export const userTokens = pgTable(
  'user_tokens',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    purpose: text().$type<UserTokenPurpose>().notNull(),
    tokenHash: bytea().notNull().unique('user_tokens_token_hash_key'),
    expiresAt: timestamptz().notNull(),
    usedAt: timestamptz(),
    revokedAt: timestamptz(),
    createdIp: inet(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index('user_tokens_user_purpose_idx').on(t.userId, t.purpose),
    check('user_tokens_purpose', sql`${t.purpose} in ('password_reset', 'activation')`),
    check('user_tokens_token_hash_length', sql`octet_length(${t.tokenHash}) = 32`),
    check('user_tokens_used_or_revoked', sql`${t.usedAt} is null or ${t.revokedAt} is null`),
  ],
);

export type UserTokenRow = typeof userTokens.$inferSelect;

export const INVITATION_STATUSES = ['sent', 'accepted', 'notified', 'expired', 'revoked'] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

/**
 * Invitations (IAM-03): one per send to a user of the company. `sent` carries an activation token
 * (7 days); `notified` (the account already has a password) has none. A tenant table: forced RLS
 * with the tenant policy and the read-only self policy (ADR 0009), so an activation can find the
 * company of its token in the self context of the token's user. At most one `sent` invitation per
 * user and company.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** The address the invitation was sent to. */
    email: citext().notNull(),
    status: text().$type<InvitationStatus>().notNull(),
    /**
     * Null for `notified`, and once the daily purge deleted the token (30 days after it was used,
     * revoked or expired).
     */
    activationTokenId: uuid().references(() => userTokens.id, { onDelete: 'set null' }),
    /** When the activation link stops working. Null for `notified`. */
    expiresAt: timestamptz(),
    /** Null when sent by the CLI or a job. */
    invitedBy: uuid().references(() => users.id),
    sentAt: timestamptz().notNull().defaultNow(),
    acceptedAt: timestamptz(),
    revokedAt: timestamptz(),
  },
  (t) => [
    unique('invitations_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('invitations_company_user_sent_key')
      .on(t.companyId, t.userId)
      .where(sql`${t.status} = 'sent'`),
    index('invitations_company_user_sent_at_idx').on(t.companyId, t.userId, t.sentAt.desc()),
    index('invitations_company_sent_at_idx').on(t.companyId, t.sentAt.desc(), t.id.desc()),
    index('invitations_user_id_idx').on(t.userId),
    index('invitations_activation_token_id_idx').on(t.activationTokenId),
    check(
      'invitations_status',
      sql`${t.status} in ('sent', 'accepted', 'notified', 'expired', 'revoked')`,
    ),
    check(
      'invitations_token_consistency',
      sql`(${t.status} = 'notified') = (${t.expiresAt} is null) and (${t.status} <> 'notified' or ${t.activationTokenId} is null)`,
    ),
    check(
      'invitations_accepted_at',
      sql`(${t.status} = 'accepted') = (${t.acceptedAt} is not null)`,
    ),
    check('invitations_revoked_at', sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`),
  ],
);

export type InvitationRow = typeof invitations.$inferSelect;

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { sessions, users } from './iam';
import { companies } from './org';

export const AUDIT_ACTOR_TYPES = ['user', 'system', 'cli'] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

/**
 * Append-only audit trail (PLT-01). A mixed platform table (ADR 0009): group events have
 * `company_id IS NULL`. RLS is forced, and `erp_app` cannot update or delete rows.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    occurredAt: timestamptz().notNull().defaultNow(),
    actorType: text().$type<AuditActorType>().notNull(),
    actorUserId: uuid().references(() => users.id),
    companyId: uuid().references(() => companies.id),
    entityType: text().notNull(),
    entityId: text(),
    action: text().notNull(),
    changes: jsonb().$type<Record<string, unknown>>(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    requestId: text(),
    ip: inet(),
    userAgent: text(),
  },
  (t) => [
    index('audit_logs_company_occurred_idx').on(t.companyId, t.occurredAt.desc().nullsFirst()),
    index('audit_logs_entity_occurred_idx').on(
      t.entityType,
      t.entityId,
      t.occurredAt.desc().nullsFirst(),
    ),
    index('audit_logs_actor_occurred_idx').on(t.actorUserId, t.occurredAt.desc().nullsFirst()),
    index('audit_logs_occurred_idx').on(t.occurredAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    check('audit_logs_actor_type', sql`${t.actorType} in ('user', 'system', 'cli')`),
    check('audit_logs_user_actor', sql`${t.actorType} <> 'user' or ${t.actorUserId} is not null`),
    check('audit_logs_entity_type_format', sql`${t.entityType} ~ '^[a-z][a-z0-9_]*$'`),
    check('audit_logs_action_format', sql`${t.action} ~ '^[a-z][a-z0-9_]*$'`),
    check('audit_logs_user_agent_length', sql`char_length(${t.userAgent}) <= 500`),
  ],
);

export type AuditLogRow = typeof auditLogs.$inferSelect;

export const FILE_PURPOSES = [
  'group_logo',
  'company_logo',
  'avatar',
  'attachment',
  'import',
  'request_attachment',
  'feedback_attachment',
] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];

/**
 * Stored files (PLT-02). A mixed platform table (ADR 0009): shared images (`group_logo`, `avatar`)
 * and feedback screenshots (`feedback_attachment`, OPS-06, the `group` scope) have no company;
 * `company_logo`, `attachment`, `import` (PPL-04 spreadsheets) and `request_attachment` rows belong
 * to a company. RLS is forced: `tenant_isolation` for company rows, `shared_read` for the shared
 * images only, `self_read` (the uploader's own rows without a company), `group_read` (every row in
 * the group context, for the feedback inbox), `tenant_or_group_insert`, and `shared_update` (soft
 * delete of rows without a company by their owner or in the group context). Rows are never
 * deleted: a soft-deleted file is purged from storage after 30 days (`purged_at`).
 */
export const files = pgTable(
  'files',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid().references(() => companies.id),
    /** Who uploaded it; for an avatar, the person. */
    ownerUserId: uuid().references(() => users.id),
    purpose: text().$type<FilePurpose>().notNull(),
    /** `company/<companyId>/<purpose>/<id>` or `shared/<purpose>/<id>`: never the file name. */
    storageKey: text().notNull(),
    originalName: text().notNull(),
    mimeType: text().notNull(),
    sizeBytes: integer().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    deletedAt: timestamptz(),
    /** When the object was removed from storage, 30 days after the soft delete. */
    purgedAt: timestamptz(),
  },
  (t) => [
    uniqueIndex('files_storage_key_key').on(t.storageKey),
    index('files_company_purpose_idx').on(t.companyId, t.purpose),
    index('files_deleted_at_idx')
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} is not null and ${t.purgedAt} is null`),
    check(
      'files_purpose',
      sql`${t.purpose} in ('group_logo', 'company_logo', 'avatar', 'attachment', 'import', 'request_attachment', 'feedback_attachment')`,
    ),
    check(
      'files_company_by_purpose',
      sql`(${t.purpose} in ('group_logo', 'avatar', 'feedback_attachment')) = (${t.companyId} is null)`,
    ),
    check('files_original_name_length', sql`char_length(${t.originalName}) between 1 and 255`),
    check('files_size_positive', sql`${t.sizeBytes} > 0`),
    check('files_purged_after_delete', sql`${t.purgedAt} is null or ${t.deletedAt} is not null`),
  ],
);

export type FileRow = typeof files.$inferSelect;

export const NOTIFICATION_CATEGORIES = [
  'approvals',
  'requests',
  'attendance',
  'leave',
  'account',
  'feedback',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * Notifications (PLT-04): one person's messages across companies. `company_id` is the company a
 * notification is about (null for account-level ones), so the table has forced RLS: `self_read` and
 * `self_update` (only `read_at`, by column grant) for the person, `tenant_or_group_insert` so a
 * company context can create notifications about itself but never read them, and `group_purge` for
 * the retention job. Senders insert without `RETURNING`; the ID is the app's UUIDv7. Types without
 * an in-app entry (`in_app = false`, for example the daily approval reminder) are stored for
 * delivery and deduplication only, and never listed or counted.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    companyId: uuid().references(() => companies.id),
    type: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    inApp: boolean().notNull().default(true),
    dedupeKey: text(),
    createdAt: timestamptz().notNull().defaultNow(),
    readAt: timestamptz(),
  },
  (t) => [
    index('notifications_user_created_idx').on(
      t.userId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('notifications_user_unread_idx')
      .on(t.userId)
      .where(sql`${t.readAt} is null and ${t.inApp}`),
    index('notifications_created_idx').on(t.createdAt),
    index('notifications_company_idx').on(t.companyId),
    uniqueIndex('notifications_user_type_dedupe_key')
      .on(t.userId, t.type, t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
    check('notifications_type_format', sql`${t.type} ~ '^[a-z][a-z_]*([.][a-z][a-z_]*)+$'`),
    check('notifications_payload_size', sql`octet_length(${t.payload}::text) <= 4096`),
    check('notifications_dedupe_key_length', sql`char_length(${t.dedupeKey}) between 1 and 200`),
  ],
);

export type NotificationRow = typeof notifications.$inferSelect;

/**
 * A person's notification settings (PLT-04): one row per type they changed. Null keeps the type's
 * default. Group-scoped (no RLS); unknown types are ignored.
 */
export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id),
    type: text().notNull(),
    email: boolean(),
    push: boolean(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'notification_preferences_pkey', columns: [t.userId, t.type] })],
);

export type NotificationPreferenceRow = typeof notificationPreferences.$inferSelect;

/** What the IAM-04 user-agent parser says about a push device. */
export interface PushSubscriptionDevice {
  readonly label: string | null;
  readonly kind: 'desktop' | 'mobile' | 'tablet' | 'unknown';
}

/**
 * Web Push subscriptions (PLT-04, ADR 0013): one per browser profile, keyed by endpoint, owned by
 * the session that registered it (deleted with it). Group-scoped, like `sessions`. The keys are
 * never logged.
 */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    sessionId: uuid()
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    endpoint: text().notNull(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    /** A short hash of the VAPID public key the device subscribed with. */
    vapidKeyId: text().notNull(),
    device: jsonb().$type<PushSubscriptionDevice>().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
    lastSuccessAt: timestamptz(),
    lastFailureAt: timestamptz(),
    /** Consecutive failures. */
    failureCount: integer().notNull().default(0),
  },
  (t) => [
    uniqueIndex('push_subscriptions_endpoint_key').on(t.endpoint),
    index('push_subscriptions_user_id_idx').on(t.userId, t.createdAt),
    index('push_subscriptions_session_id_idx').on(t.sessionId),
    check('push_subscriptions_endpoint_length', sql`char_length(${t.endpoint}) between 9 and 1000`),
    check('push_subscriptions_failure_count', sql`${t.failureCount} >= 0`),
  ],
);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;

export const FEEDBACK_CATEGORIES = ['bug', 'suggestion', 'question'] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
export const FEEDBACK_STATUSES = ['new', 'in_review', 'done'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** What the browser reports with a feedback item (OPS-06), checked by zod before it is stored. */
export interface FeedbackClientContext {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly displayMode: 'browser' | 'standalone';
  readonly language: string;
  readonly timezone: string;
  readonly online: boolean;
  readonly requestId?: string;
  readonly errorEventId?: string;
}

/**
 * Feedback from "Kirim masukan" (OPS-06). Group-scoped (no `company_id`, no RLS, guarded by the
 * API): it belongs to the group and its reporter, and Company Admins never read it. The active
 * company is context only (`context_company_id`). The message and the note may hold personal data,
 * so they never reach notifications, logs or the audit log, and an item is deleted 12 months after
 * it was resolved.
 */
export const feedback = pgTable(
  'feedback',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    reporterUserId: uuid()
      .notNull()
      .references(() => users.id),
    category: text().$type<FeedbackCategory>().notNull(),
    message: text().notNull(),
    attachmentFileId: uuid().references(() => files.id),
    contextCompanyId: uuid().references(() => companies.id),
    /** The web path only, without query or fragment. */
    route: text().notNull(),
    appVersion: text().notNull(),
    appRelease: text(),
    /** From the request header, at most 500 characters; parsed at read time. */
    userAgent: text().notNull(),
    client: jsonb().$type<FeedbackClientContext>().notNull(),
    status: text().$type<FeedbackStatus>().notNull().default('new'),
    adminNote: text(),
    statusChangedAt: timestamptz(),
    statusChangedBy: uuid().references(() => users.id),
    resolvedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index('feedback_status_created_idx').on(
      t.status,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('feedback_created_idx').on(t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index('feedback_reporter_created_idx').on(t.reporterUserId, t.createdAt.desc().nullsFirst()),
    index('feedback_resolved_at_idx').on(t.resolvedAt).where(sql`${t.resolvedAt} is not null`),
    uniqueIndex('feedback_attachment_file_key')
      .on(t.attachmentFileId)
      .where(sql`${t.attachmentFileId} is not null`),
    check('feedback_category', sql`${t.category} in ('bug', 'suggestion', 'question')`),
    check('feedback_status', sql`${t.status} in ('new', 'in_review', 'done')`),
    check('feedback_message_length', sql`char_length(${t.message}) between 10 and 2000`),
    check('feedback_route_length', sql`char_length(${t.route}) between 1 and 300`),
    check('feedback_app_version_length', sql`char_length(${t.appVersion}) between 1 and 40`),
    check('feedback_app_release_length', sql`char_length(${t.appRelease}) <= 40`),
    check('feedback_user_agent_length', sql`char_length(${t.userAgent}) <= 500`),
    check('feedback_admin_note_length', sql`char_length(${t.adminNote}) <= 2000`),
    check(
      'feedback_resolved_when_done',
      sql`(${t.status} = 'done') = (${t.resolvedAt} is not null)`,
    ),
  ],
);

export type FeedbackRow = typeof feedback.$inferSelect;

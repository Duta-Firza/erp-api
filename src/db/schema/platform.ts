import { sql } from 'drizzle-orm';
import { check, index, inet, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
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

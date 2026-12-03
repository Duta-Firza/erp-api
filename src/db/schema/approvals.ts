import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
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
import { employees } from './people';

/**
 * Request types the engine routes (APR-01). Modules that add a type extend the checks in their own
 * migration. `test_request` is the engine tests' own type: only the tests register a handler for it.
 */
export const APPROVAL_REQUEST_TYPES = [
  'leave_request',
  'leave_cancellation',
  'attendance_correction',
  'test_request',
] as const;
export type ApprovalRequestType = (typeof APPROVAL_REQUEST_TYPES)[number];

const REQUEST_TYPE_CHECK = sql.raw(
  `(${APPROVAL_REQUEST_TYPES.map((type) => `'${type}'`).join(', ')})`,
);

/** One step resolver of a flow (APR-01). */
export type StepResolver =
  | { readonly type: 'direct_manager' }
  | { readonly type: 'manager_level_n'; readonly level: number }
  | { readonly type: 'role'; readonly role: 'hr_admin' | 'company_admin' }
  | { readonly type: 'position'; readonly positionId: string }
  | { readonly type: 'user'; readonly userId: string };

export interface FlowStep {
  readonly resolver: StepResolver;
}

/**
 * Approval flows (APR-01): one per company and request type. A company without a row uses the
 * built-in default (one `direct_manager` step). Tenant table, forced RLS (`tenant_isolation`).
 */
export const approvalFlows = pgTable(
  'approval_flows',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    requestType: text().$type<ApprovalRequestType>().notNull(),
    steps: jsonb().$type<FlowStep[]>().notNull(),
    skipRepeatedApprover: boolean().notNull().default(true),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('approval_flows_company_id_id_key').on(t.companyId, t.id),
    unique('approval_flows_company_type_key').on(t.companyId, t.requestType),
    check('approval_flows_request_type', sql`${t.requestType} in ${REQUEST_TYPE_CHECK}`),
    check(
      'approval_flows_steps',
      sql`jsonb_typeof(${t.steps}) = 'array' and jsonb_array_length(${t.steps}) between 1 and 5`,
    ),
  ],
);

export type ApprovalFlowRow = typeof approvalFlows.$inferSelect;

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_CANCEL_REASONS = ['withdrawn', 'admin', 'requester_left', 'expired'] as const;
export type ApprovalCancelReason = (typeof APPROVAL_CANCEL_REASONS)[number];

/**
 * Approval instances (APR-01): one request's journey through a flow, with a snapshot of its steps.
 * At most one pending instance per request (partial unique index). Tenant table, forced RLS.
 */
export const approvalInstances = pgTable(
  'approval_instances',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    requestType: text().$type<ApprovalRequestType>().notNull(),
    /** The request module's row: no foreign key, the engine is generic. */
    requestId: uuid().notNull(),
    requesterEmployeeId: uuid().notNull(),
    requesterUserId: uuid()
      .notNull()
      .references(() => users.id),
    /** The flow row used, or null for the built-in default. */
    flowId: uuid(),
    steps: jsonb().$type<FlowStep[]>().notNull(),
    skipRepeatedApprover: boolean().notNull(),
    status: text().$type<ApprovalStatus>().notNull().default('pending'),
    /** 1-based; null once finished. */
    currentStep: integer(),
    needsAssignment: boolean().notNull().default(false),
    cancelReason: text().$type<ApprovalCancelReason>(),
    submittedAt: timestamptz().notNull().defaultNow(),
    stepStartedAt: timestamptz(),
    decidedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
    updatedAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('approval_instances_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('approval_instances_pending_request_key')
      .on(t.companyId, t.requestType, t.requestId)
      .where(sql`${t.status} = 'pending'`),
    index('approval_instances_company_status_submitted_idx').on(
      t.companyId,
      t.status,
      t.submittedAt,
    ),
    index('approval_instances_company_requester_submitted_idx').on(
      t.companyId,
      t.requesterUserId,
      t.submittedAt.desc(),
    ),
    index('approval_instances_company_request_idx').on(t.companyId, t.requestType, t.requestId),
    foreignKey({
      name: 'approval_instances_requester_fk',
      columns: [t.companyId, t.requesterEmployeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'approval_instances_flow_fk',
      columns: [t.companyId, t.flowId],
      foreignColumns: [approvalFlows.companyId, approvalFlows.id],
    }),
    check('approval_instances_request_type', sql`${t.requestType} in ${REQUEST_TYPE_CHECK}`),
    check(
      'approval_instances_status',
      sql`${t.status} in ('pending', 'approved', 'rejected', 'cancelled')`,
    ),
    check(
      'approval_instances_cancel_reason',
      sql`${t.cancelReason} in ('withdrawn', 'admin', 'requester_left', 'expired')`,
    ),
    check(
      'approval_instances_cancelled',
      sql`(${t.status} = 'cancelled') = (${t.cancelReason} is not null)`,
    ),
    check(
      'approval_instances_current_step',
      sql`(${t.status} = 'pending') = (${t.currentStep} is not null)`,
    ),
    check(
      'approval_instances_decided_at',
      sql`(${t.status} = 'pending') = (${t.decidedAt} is null)`,
    ),
  ],
);

export type ApprovalInstanceRow = typeof approvalInstances.$inferSelect;

export const ASSIGNEE_SOURCES = [
  'resolver',
  'fallback_hr_admin',
  'fallback_company_admin',
  'reassigned',
] as const;
export type AssigneeSource = (typeof ASSIGNEE_SOURCES)[number];

export const ASSIGNEE_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'superseded',
  'removed',
] as const;
export type AssigneeStatus = (typeof ASSIGNEE_STATUSES)[number];

/**
 * Who may decide each step (APR-01). Tenant table with forced RLS (`tenant_isolation`), plus the
 * read-only `self_read`, so the company switcher can count a person's pending approvals in every
 * company in one self-context query. The rows hold IDs and statuses only.
 */
export const approvalAssignees = pgTable(
  'approval_assignees',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    instanceId: uuid().notNull(),
    step: integer().notNull(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** The approver's employee record in this company, when they have one (display only). */
    employeeId: uuid(),
    source: text().$type<AssigneeSource>().notNull(),
    status: text().$type<AssigneeStatus>().notNull().default('pending'),
    assignedAt: timestamptz().notNull().defaultNow(),
    closedAt: timestamptz(),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: 'approval_assignees_instance_fk',
      columns: [t.companyId, t.instanceId],
      foreignColumns: [approvalInstances.companyId, approvalInstances.id],
    }),
    uniqueIndex('approval_assignees_pending_key')
      .on(t.companyId, t.instanceId, t.step, t.userId)
      .where(sql`${t.status} = 'pending'`),
    index('approval_assignees_company_user_status_idx').on(t.companyId, t.userId, t.status),
    index('approval_assignees_user_pending_idx').on(t.userId).where(sql`${t.status} = 'pending'`),
    index('approval_assignees_company_instance_idx').on(t.companyId, t.instanceId, t.step),
    check('approval_assignees_step', sql`${t.step} between 1 and 5`),
    check(
      'approval_assignees_source',
      sql`${t.source} in ('resolver', 'fallback_hr_admin', 'fallback_company_admin', 'reassigned')`,
    ),
    check(
      'approval_assignees_status',
      sql`${t.status} in ('pending', 'approved', 'rejected', 'superseded', 'removed')`,
    ),
    check('approval_assignees_closed_at', sql`(${t.status} = 'pending') = (${t.closedAt} is null)`),
  ],
);

export type ApprovalAssigneeRow = typeof approvalAssignees.$inferSelect;

export const APPROVAL_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'skip',
  'reassign',
  'cancel',
] as const;
export type ApprovalActionType = (typeof APPROVAL_ACTIONS)[number];

export const APPROVAL_REASON_CODES = [
  'self',
  'already_approved',
  'manager_changed',
  'position_changed',
  'role_changed',
  'approver_left',
  'withdrawn',
  'admin',
  'requester_left',
  'expired',
] as const;
export type ApprovalReasonCode = (typeof APPROVAL_REASON_CODES)[number];

/**
 * The history of an instance (APR-01). Append-only: `erp_app` may only read and insert. Tenant
 * table, forced RLS (`tenant_isolation`).
 */
export const approvalActions = pgTable(
  'approval_actions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    instanceId: uuid().notNull(),
    /** Null for `submit` and `cancel`. */
    step: integer(),
    action: text().$type<ApprovalActionType>().notNull(),
    actorType: text().$type<'user' | 'system'>().notNull(),
    actorUserId: uuid().references(() => users.id),
    reason: text(),
    reasonCode: text().$type<ApprovalReasonCode>(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    actedAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: 'approval_actions_instance_fk',
      columns: [t.companyId, t.instanceId],
      foreignColumns: [approvalInstances.companyId, approvalInstances.id],
    }),
    index('approval_actions_company_instance_acted_idx').on(t.companyId, t.instanceId, t.actedAt),
    index('approval_actions_company_actor_acted_idx').on(
      t.companyId,
      t.actorUserId,
      t.actedAt.desc(),
    ),
    check(
      'approval_actions_action',
      sql`${t.action} in ('submit', 'approve', 'reject', 'skip', 'reassign', 'cancel')`,
    ),
    check('approval_actions_actor_type', sql`${t.actorType} in ('user', 'system')`),
    check(
      'approval_actions_user_actor',
      sql`${t.actorType} <> 'user' or ${t.actorUserId} is not null`,
    ),
    check('approval_actions_reason_length', sql`char_length(${t.reason}) between 1 and 500`),
    check(
      'approval_actions_reason_code',
      sql`${t.reasonCode} in ('self', 'already_approved', 'manager_changed', 'position_changed', 'role_changed', 'approver_left', 'withdrawn', 'admin', 'requester_left', 'expired')`,
    ),
  ],
);

export type ApprovalActionRow = typeof approvalActions.$inferSelect;

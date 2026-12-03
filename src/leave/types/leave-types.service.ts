import { Injectable } from '@nestjs/common';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  LEAVE_CATEGORIES,
  type LeaveCategory,
  type LeaveColor,
  type LeavePolicyRow,
  type LeaveTypeRow,
  leavePolicies,
  leaveTypes,
} from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { LeaveFacts } from '../leave-facts';
import { DEFAULT_POLICY, type LeavePolicy, policyErrors } from '../policies/policy-rules';
import { LeaveSetupService, policyValues } from './leave-setup.service';
import { LEAVE_TYPE_TEMPLATES, templateByCode } from './leave-type-templates';
import { ruleLine } from './rule-line';

export interface LeaveTypeView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly category: LeaveCategory;
  readonly description: string | null;
  readonly color: LeaveColor;
  readonly paid: boolean;
  readonly templateCode: string | null;
  readonly reviewed: boolean;
  readonly reviewedAt: string | null;
  readonly sortOrder: number;
  readonly archived: boolean;
  readonly policy: LeavePolicy;
  readonly ruleLine: string;
  readonly pendingRequestCount: number;
  readonly balanceHolderCount: number;
  readonly updatedAt: string;
}

export interface NewLeaveType {
  readonly code: string;
  readonly name: string;
  readonly category: LeaveCategory;
  readonly description?: string | null | undefined;
  readonly color: LeaveColor;
  readonly paid: boolean;
  readonly policy?: Partial<LeavePolicy> | undefined;
}

export type LeaveTypePatch = Partial<
  Pick<LeaveTypeRow, 'code' | 'name' | 'category' | 'description' | 'color' | 'paid' | 'sortOrder'>
>;

/** A policy from its row. */
export function toPolicy(row: LeavePolicyRow): LeavePolicy {
  return {
    counting: row.counting,
    tracksBalance: row.tracksBalance,
    accrualMethod: row.accrualMethod,
    entitlementDays: row.entitlementDays,
    eligibilityMonths: row.eligibilityMonths,
    milestoneYears: row.milestoneYears,
    firstYearProration: row.firstYearProration,
    carryOverMaxDays: row.carryOverMaxDays,
    carryOverExpiryMonths: row.carryOverExpiryMonths,
    negativeLimitDays: row.negativeLimitDays,
    allowHalfDay: row.allowHalfDay,
    minNoticeDays: row.minNoticeDays,
    maxBackdateDays: row.maxBackdateDays,
    maxDaysPerRequest: row.maxDaysPerRequest,
    periodLimitDays: row.periodLimitDays,
    periodLimitUnit: row.periodLimitUnit,
    attachmentMode: row.attachmentMode,
    attachmentRequiredFromDays: row.attachmentRequiredFromDays,
    eligibleEmploymentTypes: row.eligibleEmploymentTypes,
    eligibleGender: row.eligibleGender,
    selfService: row.selfService,
  };
}

/** `422 VALIDATION_FAILED` with the policy's consistency errors. */
export function requireValidPolicy(policy: LeavePolicy, prefix = ''): void {
  const errors = policyErrors(policy);
  if (errors.length > 0) {
    throw new ProblemException({
      status: 422,
      code: 'VALIDATION_FAILED',
      detail: 'The leave policy is not consistent.',
      errors: errors.map((error) => ({ ...error, path: `${prefix}${error.path}` })),
    });
  }
}

/**
 * Leave types and their policies (LEV-01, LEV-02), in the request's tenant transaction. Nothing is
 * deleted: types are archived and restored.
 */
@Injectable()
export class LeaveTypesService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly setup: LeaveSetupService,
    private readonly facts: LeaveFacts,
  ) {}

  /** Types with their policies, grouped by category then sort order. */
  async list(companyId: string, options: { includeArchived: boolean }): Promise<LeaveTypeView[]> {
    const rows = await this.db
      .requireTransaction()
      .select({ type: leaveTypes, policy: leavePolicies })
      .from(leaveTypes)
      .innerJoin(
        leavePolicies,
        and(
          eq(leavePolicies.companyId, leaveTypes.companyId),
          eq(leavePolicies.leaveTypeId, leaveTypes.id),
        ),
      )
      .where(
        and(
          eq(leaveTypes.companyId, companyId),
          options.includeArchived ? undefined : isNull(leaveTypes.archivedAt),
        ),
      )
      .orderBy(asc(leaveTypes.sortOrder), asc(leaveTypes.name));
    const pending = await this.facts.pendingRequestCounts(companyId);
    const holders = await this.facts.balanceHolderCounts(companyId);
    return rows
      .sort(
        (a, b) =>
          LEAVE_CATEGORIES.indexOf(a.type.category) - LEAVE_CATEGORIES.indexOf(b.type.category) ||
          a.type.sortOrder - b.type.sortOrder ||
          a.type.name.localeCompare(b.type.name),
      )
      .map((row) =>
        toView(row.type, row.policy, pending.get(row.type.id), holders.get(row.type.id)),
      );
  }

  async get(companyId: string, id: string): Promise<LeaveTypeView> {
    const { type, policy } = await this.row(companyId, id);
    const pending = await this.facts.pendingRequestCounts(companyId);
    const holders = await this.facts.balanceHolderCounts(companyId);
    return toView(type, policy, pending.get(id), holders.get(id));
  }

  /** A type with its policy, or `404`. */
  async row(companyId: string, id: string, lock = false) {
    const query = this.db
      .requireTransaction()
      .select({ type: leaveTypes, policy: leavePolicies })
      .from(leaveTypes)
      .innerJoin(
        leavePolicies,
        and(
          eq(leavePolicies.companyId, leaveTypes.companyId),
          eq(leavePolicies.leaveTypeId, leaveTypes.id),
        ),
      )
      .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.id, id)));
    const [row] = lock ? await query.for('update') : await query;
    if (row === undefined) {
      throw notFoundProblem('No such leave type.');
    }
    return { type: row.type, policy: row.policy };
  }

  async createFromTemplate(companyId: string, templateCode: string): Promise<LeaveTypeView> {
    const template = templateByCode(templateCode);
    if (template === undefined) {
      throw fieldProblem('LEAVE_TEMPLATE_UNKNOWN', 'templateCode', 'Unknown leave type template.');
    }
    const existing = (await this.list(companyId, { includeArchived: true })).find(
      (type) => type.templateCode === templateCode || type.code === templateCode,
    );
    if (existing !== undefined) {
      throw fieldProblem(
        'LEAVE_TYPE_CODE_TAKEN',
        'templateCode',
        existing.archived
          ? 'This template’s type is archived: restore it instead.'
          : 'The company already has this type.',
      );
    }
    const id = await this.setup.createFromTemplate(
      companyId,
      template,
      LEAVE_TYPE_TEMPLATES.indexOf(template) + 1,
      'template',
      currentUserId(),
    );
    if (id === null) {
      throw new Error('The template type could not be created');
    }
    return this.get(companyId, id);
  }

  async create(companyId: string, input: NewLeaveType): Promise<LeaveTypeView> {
    const policy: LeavePolicy = { ...DEFAULT_POLICY, ...stripUndefined(input.policy ?? {}) };
    requireValidPolicy(policy, 'policy.');
    const tx = this.db.requireTransaction();
    const actor = currentUserId();
    let row: LeaveTypeRow | undefined;
    try {
      [row] = await tx
        .insert(leaveTypes)
        .values({
          companyId,
          code: input.code,
          name: input.name,
          category: input.category,
          description: input.description ?? null,
          color: input.color,
          paid: input.paid,
          templateCode: null,
          sortOrder: 100,
          createdBy: actor,
          updatedBy: actor,
        })
        .returning();
    } catch (error) {
      if (uniqueViolationConstraint(error) === 'leave_types_company_code_key') {
        throw codeTaken();
      }
      throw error;
    }
    if (row === undefined) {
      throw new Error('insert into leave_types returned nothing');
    }
    await tx.insert(leavePolicies).values({
      companyId,
      leaveTypeId: row.id,
      ...policyValues(policy),
      updatedBy: actor,
    });
    await this.audit.record({
      entityType: 'leave_type',
      entityId: row.id,
      action: 'create',
      changes: createdValues({ ...input, policy: { ...policy } }),
    });
    return this.get(companyId, row.id);
  }

  async update(companyId: string, id: string, patch: LeaveTypePatch): Promise<LeaveTypeView> {
    const { type } = await this.row(companyId, id, true);
    const fields = stripUndefined(patch);
    const changes = diffChanges(type, fields);
    if (hasChanges(changes)) {
      try {
        await this.db
          .requireTransaction()
          .update(leaveTypes)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.id, id)));
      } catch (error) {
        if (uniqueViolationConstraint(error) === 'leave_types_company_code_key') {
          throw codeTaken();
        }
        throw error;
      }
      await this.audit.record({
        entityType: 'leave_type',
        entityId: id,
        action: 'update',
        changes,
      });
    }
    return this.get(companyId, id);
  }

  async archive(companyId: string, id: string): Promise<LeaveTypeView> {
    const { type } = await this.row(companyId, id, true);
    if (type.archivedAt !== null) {
      throw conflictProblem('LEAVE_TYPE_ALREADY_ARCHIVED', 'This leave type is already archived.');
    }
    await this.setArchived(companyId, id, new Date(), 'archive');
    return this.get(companyId, id);
  }

  async restore(companyId: string, id: string): Promise<LeaveTypeView> {
    const { type } = await this.row(companyId, id, true);
    if (type.archivedAt === null) {
      throw conflictProblem('LEAVE_TYPE_NOT_ARCHIVED', 'This leave type is not archived.');
    }
    await this.setArchived(companyId, id, null, 'restore');
    return this.get(companyId, id);
  }

  /** "Tandai sudah diverifikasi": HR confirmed the seeded values. */
  async markReviewed(companyId: string, id: string): Promise<LeaveTypeView> {
    await this.row(companyId, id, true);
    const actor = currentUserId();
    await this.db
      .requireTransaction()
      .update(leaveTypes)
      .set({ reviewedAt: new Date(), reviewedBy: actor, updatedAt: new Date(), updatedBy: actor })
      .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.id, id)));
    await this.audit.record({ entityType: 'leave_type', entityId: id, action: 'review' });
    return this.get(companyId, id);
  }

  /** LEV-02: changes any policy field. Turning `tracksBalance` off with ledger rows is refused. */
  async updatePolicy(
    companyId: string,
    id: string,
    patch: Partial<LeavePolicy>,
  ): Promise<LeaveTypeView> {
    const { policy } = await this.row(companyId, id, true);
    const before = toPolicy(policy);
    const after: LeavePolicy = { ...before, ...stripUndefined(patch) };
    requireValidPolicy(after);
    if (
      before.tracksBalance &&
      !after.tracksBalance &&
      (await this.facts.typeHasLedger(companyId, id))
    ) {
      throw conflictProblem(
        'LEAVE_TYPE_IN_USE',
        'This type has balance entries: its balance cannot be turned off.',
      );
    }
    const changes = diffChanges(before, after);
    if (hasChanges(changes)) {
      await this.db
        .requireTransaction()
        .update(leavePolicies)
        .set({ ...policyValues(after), updatedAt: new Date(), updatedBy: currentUserId() })
        .where(and(eq(leavePolicies.companyId, companyId), eq(leavePolicies.leaveTypeId, id)));
      await this.audit.record({
        entityType: 'leave_policy',
        entityId: id,
        action: 'update',
        changes,
      });
    }
    return this.get(companyId, id);
  }

  /** Templates the company does not have, and the archived types that point to "Pulihkan". */
  async templates(companyId: string) {
    const types = await this.list(companyId, { includeArchived: true });
    return LEAVE_TYPE_TEMPLATES.flatMap((template) => {
      const existing = types.find(
        (type) => type.templateCode === template.code || type.code === template.code,
      );
      if (existing !== undefined && !existing.archived) {
        return [];
      }
      return [
        {
          templateCode: template.code,
          name: template.name,
          category: template.category,
          summary: ruleLine(template.policy, 'id'),
          legalBasis: template.legalBasis,
          archivedTypeId: existing?.id ?? null,
        },
      ];
    });
  }

  private async setArchived(
    companyId: string,
    id: string,
    archivedAt: Date | null,
    action: 'archive' | 'restore',
  ) {
    await this.db
      .requireTransaction()
      .update(leaveTypes)
      .set({ archivedAt, updatedAt: new Date(), updatedBy: currentUserId() })
      .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.id, id)));
    await this.audit.record({ entityType: 'leave_type', entityId: id, action });
  }
}

function toView(
  type: LeaveTypeRow,
  policyRow: LeavePolicyRow,
  pending = 0,
  holders = 0,
): LeaveTypeView {
  const policy = toPolicy(policyRow);
  return {
    id: type.id,
    code: type.code,
    name: type.name,
    category: type.category,
    description: type.description,
    color: type.color,
    paid: type.paid,
    templateCode: type.templateCode,
    reviewed: type.reviewedAt !== null,
    reviewedAt: type.reviewedAt?.toISOString() ?? null,
    sortOrder: type.sortOrder,
    archived: type.archivedAt !== null,
    policy,
    ruleLine: ruleLine(policy, 'id'),
    pendingRequestCount: pending,
    balanceHolderCount: holders,
    updatedAt: type.updatedAt.toISOString(),
  };
}

function codeTaken(): ProblemException {
  return fieldProblem('LEAVE_TYPE_CODE_TAKEN', 'code', 'This code is already used in the company.');
}

function stripUndefined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

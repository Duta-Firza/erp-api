import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type ApprovalFlowRow,
  type ApprovalRequestType,
  approvalFlows,
  type FlowStep,
  type StepResolver,
} from '../../db/schema';
import { PositionsService } from '../../org/positions/positions.service';
import { AuditService } from '../../platform/audit/audit.service';
import { diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { ApproverDirectory } from '../engine/approver-directory';
import { ApprovalHandlerRegistry } from '../engine/contract';
import {
  DEFAULT_FLOW,
  type FlowFieldError,
  flowStructureErrors,
  resolveStep,
} from '../engine/step-resolution';

export type FlowWarningCode =
  | 'user_not_member'
  | 'position_archived'
  | 'position_unfilled'
  | 'role_unassigned';

export interface FlowView {
  readonly requestType: ApprovalRequestType;
  readonly steps: { resolver: StepResolver; label: string }[];
  readonly skipRepeatedApprover: boolean;
  readonly isDefault: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: { id: string; fullName: string } | null;
  readonly warnings: { step: number; code: FlowWarningCode }[];
  /** Names of the named users and positions in the steps. */
  readonly references: {
    users: { id: string; fullName: string }[];
    positions: { id: string; title: string; archived: boolean }[];
  };
}

export interface PreviewStep {
  readonly step: number;
  readonly outcome: 'approvers' | 'skip' | 'needs_assignment';
  readonly source: 'resolver' | 'fallback_hr_admin' | 'fallback_company_admin' | null;
  readonly skipReason: 'self' | 'already_approved' | null;
  readonly approvers: string[];
}

const LABELS = {
  id: {
    direct_manager: 'Atasan langsung',
    manager_level_n: (level: number) => `Atasan tingkat ke-${level}`,
    hr_admin: 'HR Admin',
    company_admin: 'Company Admin',
    position: (title: string) => `Jabatan: ${title}`,
  },
  en: {
    direct_manager: 'Direct manager',
    manager_level_n: (level: number) => `Manager level ${level}`,
    hr_admin: 'HR Admin',
    company_admin: 'Company Admin',
    position: (title: string) => `Position: ${title}`,
  },
} as const;

/**
 * The approval flows of a company (APR-01): one per request type, or the built-in default. Saving
 * stores a row (only new requests use it); resetting goes back to the default. Runs in the request's
 * tenant transaction.
 */
@Injectable()
export class ApprovalFlowsService {
  constructor(
    private readonly db: DbContext,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly directory: ApproverDirectory,
    private readonly positions: PositionsService,
    private readonly audit: AuditService,
  ) {}

  /** A registered request type, or `404`. */
  requireType(type: string): ApprovalRequestType {
    if (!this.registry.has(type)) {
      throw notFoundProblem('Unknown request type.');
    }
    return type;
  }

  async list(companyId: string, locale: 'id' | 'en'): Promise<FlowView[]> {
    const rows = await this.rows(companyId);
    const views: FlowView[] = [];
    for (const type of this.registry.types()) {
      views.push(await this.view(companyId, type, rows.get(type), locale));
    }
    return views;
  }

  async get(companyId: string, type: ApprovalRequestType, locale: 'id' | 'en'): Promise<FlowView> {
    return this.view(companyId, type, (await this.rows(companyId)).get(type), locale);
  }

  async save(
    companyId: string,
    type: ApprovalRequestType,
    input: { steps: FlowStep[]; skipRepeatedApprover: boolean },
    locale: 'id' | 'en',
  ): Promise<FlowView> {
    await this.validate(companyId, input.steps);
    const tx = this.db.requireTransaction();
    const before = (await this.rows(companyId)).get(type);
    const actor = currentUserId();
    const now = new Date();
    await tx
      .insert(approvalFlows)
      .values({
        companyId,
        requestType: type,
        steps: input.steps,
        skipRepeatedApprover: input.skipRepeatedApprover,
        createdBy: actor,
        updatedBy: actor,
      })
      .onConflictDoUpdate({
        target: [approvalFlows.companyId, approvalFlows.requestType],
        set: {
          steps: input.steps,
          skipRepeatedApprover: input.skipRepeatedApprover,
          updatedAt: now,
          updatedBy: actor,
        },
      });
    const changes = diffChanges(
      {
        steps: before?.steps ?? DEFAULT_FLOW.steps,
        skipRepeatedApprover: before?.skipRepeatedApprover ?? DEFAULT_FLOW.skipRepeatedApprover,
      },
      { steps: input.steps, skipRepeatedApprover: input.skipRepeatedApprover },
    );
    if (hasChanges(changes) || before === undefined) {
      await this.audit.record({
        entityType: 'approval_flow',
        entityId: type,
        action: 'update',
        changes,
        metadata: { requestType: type },
      });
    }
    return this.get(companyId, type, locale);
  }

  /** Back to the built-in default: the company's row is removed. */
  async reset(
    companyId: string,
    type: ApprovalRequestType,
    locale: 'id' | 'en',
  ): Promise<FlowView> {
    const tx = this.db.requireTransaction();
    const before = (await this.rows(companyId)).get(type);
    if (before !== undefined) {
      // Pending instances keep their snapshot; only the link to the row goes.
      await tx
        .update(approvalFlows)
        .set({
          steps: DEFAULT_FLOW.steps,
          skipRepeatedApprover: DEFAULT_FLOW.skipRepeatedApprover,
          updatedAt: new Date(),
          updatedBy: currentUserId(),
        })
        .where(and(eq(approvalFlows.companyId, companyId), eq(approvalFlows.id, before.id)));
    }
    await this.audit.record({
      entityType: 'approval_flow',
      entityId: type,
      action: 'reset',
      changes: diffChanges(
        {
          steps: before?.steps ?? DEFAULT_FLOW.steps,
          skipRepeatedApprover: before?.skipRepeatedApprover ?? DEFAULT_FLOW.skipRepeatedApprover,
        },
        { steps: DEFAULT_FLOW.steps, skipRepeatedApprover: DEFAULT_FLOW.skipRepeatedApprover },
      ),
      metadata: { requestType: type },
    });
    return this.get(companyId, type, locale);
  }

  /**
   * "Coba alur": who would approve each step for an employee today, with the saved or the given
   * steps. Approvers of an earlier step with a single approver count as having approved it.
   */
  async preview(
    companyId: string,
    type: ApprovalRequestType,
    input: { employeeId: string; steps?: FlowStep[]; skipRepeatedApprover?: boolean },
  ): Promise<PreviewStep[]> {
    const saved = (await this.rows(companyId)).get(type);
    const steps = input.steps ?? saved?.steps ?? DEFAULT_FLOW.steps;
    if (input.steps !== undefined) {
      await this.validate(companyId, input.steps);
    }
    const skipRepeated =
      input.skipRepeatedApprover ??
      saved?.skipRepeatedApprover ??
      DEFAULT_FLOW.skipRepeatedApprover;
    const requesterUserId = await this.directory.userOfEmployee(companyId, input.employeeId);
    if (requesterUserId === undefined) {
      throw new ProblemException({
        status: 422,
        code: 'VALIDATION_FAILED',
        detail: 'Choose an employee of this company.',
        errors: [{ path: 'employeeId', code: 'employee_not_found', message: 'Unknown employee' }],
      });
    }
    const approvedEarlier = new Set<string>();
    const result: PreviewStep[] = [];
    for (const [index, step] of steps.entries()) {
      const candidates = await this.directory.candidates(
        companyId,
        step.resolver,
        input.employeeId,
      );
      const outcome = resolveStep(candidates, requesterUserId, {
        skipRepeatedApprover: skipRepeated,
        approvedEarlier,
      });
      result.push({
        step: index + 1,
        outcome: outcome.outcome,
        source: outcome.outcome === 'approvers' ? outcome.source : null,
        skipReason: outcome.outcome === 'skip' ? outcome.reason : null,
        approvers: outcome.outcome === 'approvers' ? outcome.approvers : [],
      });
      if (outcome.outcome === 'approvers' && outcome.approvers.length === 1) {
        approvedEarlier.add(outcome.approvers[0] ?? '');
      }
    }
    return result;
  }

  private async validate(companyId: string, steps: readonly FlowStep[]): Promise<void> {
    const errors: FlowFieldError[] = flowStructureErrors(steps);
    for (const [index, step] of steps.entries()) {
      const resolver = step.resolver;
      if (resolver.type === 'position') {
        const position = await this.positions.find(companyId, resolver.positionId);
        if (position === undefined || position.archivedAt !== null) {
          errors.push({
            path: `steps.${index}.resolver.positionId`,
            code: 'position_not_found',
            message: 'Unknown or archived position.',
          });
        }
      }
      if (resolver.type === 'user') {
        const members = await this.directory.activeMembers(companyId, [resolver.userId]);
        if (!members.has(resolver.userId)) {
          errors.push({
            path: `steps.${index}.resolver.userId`,
            code: 'user_not_member',
            message: 'Not a member of this company.',
          });
        }
      }
    }
    if (errors.length > 0) {
      throw new ProblemException({
        status: 422,
        code: 'VALIDATION_FAILED',
        detail: 'The flow is not valid.',
        errors,
      });
    }
  }

  private async view(
    companyId: string,
    type: ApprovalRequestType,
    row: ApprovalFlowRow | undefined,
    locale: 'id' | 'en',
  ): Promise<FlowView> {
    const steps = row?.steps ?? DEFAULT_FLOW.steps;
    const isDefault = row === undefined || isDefaultSteps(row);
    const userIds = steps.flatMap((step) =>
      step.resolver.type === 'user' ? [step.resolver.userId] : [],
    );
    const people = await this.directory.people([
      ...userIds,
      ...(row?.updatedBy === null || row === undefined ? [] : [row.updatedBy]),
    ]);
    const positions: { id: string; title: string; archived: boolean }[] = [];
    for (const step of steps) {
      if (step.resolver.type === 'position') {
        const position = await this.positions.find(companyId, step.resolver.positionId);
        positions.push({
          id: step.resolver.positionId,
          title: position?.title ?? '—',
          archived: position === undefined || position.archivedAt !== null,
        });
      }
    }
    const warnings: { step: number; code: FlowWarningCode }[] = [];
    const admins = await this.directory.admins(companyId);
    for (const [index, step] of steps.entries()) {
      const resolver = step.resolver;
      if (resolver.type === 'user') {
        const members = await this.directory.activeMembers(companyId, [resolver.userId]);
        if (!members.has(resolver.userId)) {
          warnings.push({ step: index + 1, code: 'user_not_member' });
        }
      } else if (resolver.type === 'position') {
        const position = positions.find((item) => item.id === resolver.positionId);
        if (position?.archived !== false) {
          warnings.push({ step: index + 1, code: 'position_archived' });
        } else {
          const holders = await this.directory.candidates(
            companyId,
            resolver,
            '00000000-0000-0000-0000-000000000000',
          );
          if (holders.resolved.length === 0) {
            warnings.push({ step: index + 1, code: 'position_unfilled' });
          }
        }
      } else if (resolver.type === 'role') {
        const holders = resolver.role === 'hr_admin' ? admins.hrAdmins : admins.companyAdmins;
        if (holders.length === 0) {
          warnings.push({ step: index + 1, code: 'role_unassigned' });
        }
      }
    }
    const labels = LABELS[locale];
    return {
      requestType: type,
      steps: steps.map((step) => ({
        resolver: step.resolver,
        label: labelOf(step.resolver, labels, people, positions),
      })),
      skipRepeatedApprover: row?.skipRepeatedApprover ?? DEFAULT_FLOW.skipRepeatedApprover,
      isDefault,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      updatedBy:
        row === undefined || row.updatedBy === null
          ? null
          : { id: row.updatedBy, fullName: people.get(row.updatedBy)?.fullName ?? '—' },
      warnings,
      references: {
        users: userIds.map((id) => ({ id, fullName: people.get(id)?.fullName ?? '—' })),
        positions,
      },
    };
  }

  private async rows(companyId: string): Promise<Map<ApprovalRequestType, ApprovalFlowRow>> {
    const rows = await this.db
      .requireTransaction()
      .select()
      .from(approvalFlows)
      .where(eq(approvalFlows.companyId, companyId));
    return new Map(rows.map((row) => [row.requestType, row]));
  }
}

function isDefaultSteps(row: ApprovalFlowRow): boolean {
  return (
    row.skipRepeatedApprover === DEFAULT_FLOW.skipRepeatedApprover &&
    JSON.stringify(row.steps) === JSON.stringify(DEFAULT_FLOW.steps)
  );
}

function labelOf(
  resolver: StepResolver,
  labels: (typeof LABELS)['id' | 'en'],
  people: ReadonlyMap<string, { fullName: string }>,
  positions: readonly { id: string; title: string }[],
): string {
  switch (resolver.type) {
    case 'direct_manager':
      return labels.direct_manager;
    case 'manager_level_n':
      return labels.manager_level_n(resolver.level);
    case 'role':
      return labels[resolver.role];
    case 'position':
      return labels.position(
        positions.find((item) => item.id === resolver.positionId)?.title ?? '—',
      );
    case 'user':
      return people.get(resolver.userId)?.fullName ?? '—';
  }
}

import { Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type ApprovalActionRow,
  type ApprovalAssigneeRow,
  type ApprovalInstanceRow,
  approvalActions,
  approvalAssignees,
  approvalInstances,
  type StepResolver,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { DirectoryReader } from '../../people/directory/directory-reader';
import { EmployeeReader } from '../../people/employees/employee-reader';
import {
  type ApprovalCard,
  type ApprovalDescribeContext,
  ApprovalHandlerRegistry,
} from '../engine/contract';

export type ViewerRelation = ApprovalDescribeContext['viewer']['relation'];

export interface ApprovalViewer {
  readonly userId: string;
  readonly locale: 'id' | 'en';
  /** `approvals.request.read` in the company. */
  readonly canReadAll: boolean;
  /** `approvals.request.manage` in the company. */
  readonly canManage: boolean;
}

export interface PersonRef {
  readonly userId: string;
  readonly employeeId: string | null;
  readonly fullName: string;
  readonly avatarUrl: string | null;
  readonly positionTitle: string | null;
}

/** "Pengajuan tidak tersedia": the card of a request its module cannot describe. */
export function unavailableCard(locale: 'id' | 'en'): ApprovalCard {
  return {
    title: locale === 'en' ? 'Request not available' : 'Pengajuan tidak tersedia',
    subtitle: null,
    period: null,
    link: '',
    facts: [],
    requestStatus: null,
  };
}

/**
 * Reads approval instances for people (APR-01, APR-02): who may see one, its card from the
 * module's `describe`, its steps, history and the actions the viewer may take. Runs in the request's
 * tenant transaction.
 */
@Injectable()
export class ApprovalDetailService {
  constructor(
    private readonly db: DbContext,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly directory: DirectoryReader,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
  ) {}

  async instance(companyId: string, id: string): Promise<ApprovalInstanceRow | undefined> {
    const [row] = await this.db
      .requireTransaction()
      .select()
      .from(approvalInstances)
      .where(and(eq(approvalInstances.companyId, companyId), eq(approvalInstances.id, id)));
    return row;
  }

  /**
   * The viewer's relation to an instance: the requester, a current or past assignee, or an admin
   * with `approvals.request.read`; null for everyone else (`404`).
   */
  async relation(
    instance: ApprovalInstanceRow,
    viewer: ApprovalViewer,
  ): Promise<ViewerRelation | null> {
    if (instance.requesterUserId === viewer.userId) {
      return 'requester';
    }
    const [assignee] = await this.db
      .requireTransaction()
      .select({ id: approvalAssignees.id })
      .from(approvalAssignees)
      .where(
        and(
          eq(approvalAssignees.companyId, instance.companyId),
          eq(approvalAssignees.instanceId, instance.id),
          eq(approvalAssignees.userId, viewer.userId),
        ),
      )
      .limit(1);
    if (assignee !== undefined) {
      return 'approver';
    }
    return viewer.canReadAll ? 'admin' : null;
  }

  /** The instance if the viewer may see it, else `404`. */
  async visible(
    companyId: string,
    id: string,
    viewer: ApprovalViewer,
  ): Promise<{ instance: ApprovalInstanceRow; relation: ViewerRelation }> {
    const instance = await this.instance(companyId, id);
    const relation = instance === undefined ? null : await this.relation(instance, viewer);
    if (instance === undefined || relation === null) {
      throw notFoundProblem('No such approval.');
    }
    return { instance, relation };
  }

  async detail(companyId: string, id: string, viewer: ApprovalViewer) {
    const { instance, relation } = await this.visible(companyId, id, viewer);
    const tx = this.db.requireTransaction();
    const assignees = await tx
      .select()
      .from(approvalAssignees)
      .where(
        and(
          eq(approvalAssignees.companyId, companyId),
          eq(approvalAssignees.instanceId, instance.id),
        ),
      )
      .orderBy(
        asc(approvalAssignees.step),
        asc(approvalAssignees.assignedAt),
        asc(approvalAssignees.id),
      );
    const actions = await tx
      .select()
      .from(approvalActions)
      .where(
        and(eq(approvalActions.companyId, companyId), eq(approvalActions.instanceId, instance.id)),
      )
      .orderBy(asc(approvalActions.actedAt), asc(approvalActions.id));
    const names = await this.names([
      ...assignees.map((row) => row.userId),
      ...actions.flatMap((row) => (row.actorUserId === null ? [] : [row.actorUserId])),
    ]);
    const card =
      (
        await this.cards(companyId, instance.requestType, [instance.requestId], viewer, relation)
      ).get(instance.requestId) ?? unavailableCard(viewer.locale);
    const requester = (await this.people(companyId, [instance.requesterEmployeeId])).get(
      instance.requesterEmployeeId,
    );
    const pendingMine =
      instance.status === 'pending' &&
      assignees.some(
        (row) =>
          row.step === instance.currentStep &&
          row.status === 'pending' &&
          row.userId === viewer.userId,
      );
    return {
      id: instance.id,
      requestType: instance.requestType,
      requestId: instance.requestId,
      status: instance.status,
      currentStep: instance.currentStep,
      totalSteps: instance.steps.length,
      needsAssignment: instance.needsAssignment,
      cancelReason: instance.cancelReason,
      submittedAt: instance.submittedAt.toISOString(),
      stepStartedAt: instance.stepStartedAt?.toISOString() ?? null,
      decidedAt: instance.decidedAt?.toISOString() ?? null,
      requester: requester ?? {
        userId: instance.requesterUserId,
        employeeId: instance.requesterEmployeeId,
        fullName: '—',
        avatarUrl: null,
        positionTitle: null,
      },
      card,
      steps: instance.steps.map((step, index) =>
        stepView(index + 1, step.resolver, instance, assignees, actions, names),
      ),
      history: actions.map((row) => ({
        id: row.id,
        action: row.action,
        step: row.step,
        actor:
          row.actorType === 'user' && row.actorUserId !== null
            ? {
                type: 'user' as const,
                userId: row.actorUserId,
                fullName: names.get(row.actorUserId) ?? '—',
              }
            : { type: 'system' as const, userId: null, fullName: null },
        reason: row.reason,
        reasonCode: row.reasonCode,
        metadata: row.metadata,
        actedAt: row.actedAt.toISOString(),
      })),
      can: {
        approve: pendingMine,
        reject: pendingMine,
        withdraw: instance.status === 'pending' && relation === 'requester',
        reassign: instance.status === 'pending' && viewer.canManage,
      },
    };
  }

  /**
   * Cards of one request type for a page: one `describe` call, with a placeholder for every ID the
   * module could not describe.
   */
  async cards(
    companyId: string,
    type: ApprovalInstanceRow['requestType'],
    requestIds: readonly string[],
    viewer: Pick<ApprovalViewer, 'userId' | 'locale'>,
    relation: ViewerRelation,
  ): Promise<Map<string, ApprovalCard>> {
    const handler = this.registry.get(type);
    const result = new Map<string, ApprovalCard>();
    if (handler !== undefined && requestIds.length > 0) {
      const cards = await handler.describe(
        { companyId, locale: viewer.locale, viewer: { userId: viewer.userId, relation } },
        requestIds,
      );
      for (const [key, card] of cards) {
        result.set(key, { ...card, facts: card.facts.slice(0, 6) });
      }
    }
    for (const id of requestIds) {
      if (!result.has(id)) {
        result.set(id, unavailableCard(viewer.locale));
      }
    }
    return result;
  }

  /** Display data of employees of the company (requesters). */
  async people(companyId: string, employeeIds: readonly string[]): Promise<Map<string, PersonRef>> {
    const cards = await this.directory.cardsFor(companyId, employeeIds);
    const rows = new Map(
      (await this.employees.rowsByIds(companyId, employeeIds)).map((row) => [row.id, row.userId]),
    );
    const result = new Map<string, PersonRef>();
    for (const id of employeeIds) {
      const card = cards.get(id);
      if (card === undefined) {
        continue;
      }
      result.set(id, {
        userId: rows.get(id) ?? '',
        employeeId: id,
        fullName: card.fullName,
        avatarUrl: card.avatarUrl,
        positionTitle: card.primaryPosition?.title ?? null,
      });
    }
    return result;
  }

  /** Users with their avatars, for approver lists. */
  async userRefs(userIds: readonly string[]) {
    const rows = await this.users.findMany(userIds);
    return new Map(
      await Promise.all(
        rows.map(
          async (row) =>
            [
              row.id,
              {
                userId: row.id,
                fullName: row.fullName,
                avatarUrl: await this.users.avatarUrl(row.avatarFileId),
              },
            ] as const,
        ),
      ),
    );
  }

  private async names(userIds: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.users.findMany(userIds);
    return new Map(rows.map((row) => [row.id, row.fullName]));
  }
}

type StepStatus = 'waiting' | 'pending' | 'approved' | 'rejected' | 'skipped' | 'cancelled';

function stepView(
  step: number,
  resolver: StepResolver,
  instance: ApprovalInstanceRow,
  assignees: readonly ApprovalAssigneeRow[],
  actions: readonly ApprovalActionRow[],
  names: ReadonlyMap<string, string>,
) {
  const own = assignees.filter((row) => row.step === step);
  const decision = actions.find(
    (row) => row.step === step && (row.action === 'approve' || row.action === 'reject'),
  );
  const skipped = actions.find((row) => row.step === step && row.action === 'skip');
  let status: StepStatus;
  if (decision !== undefined) {
    status = decision.action === 'approve' ? 'approved' : 'rejected';
  } else if (skipped !== undefined) {
    status = 'skipped';
  } else if (instance.status === 'pending') {
    status = instance.currentStep === step ? 'pending' : 'waiting';
  } else {
    status = 'cancelled';
  }
  return {
    step,
    resolver,
    status,
    skipReason: skipped?.reasonCode ?? null,
    decidedAt: decision?.actedAt.toISOString() ?? null,
    assignees: own.map((row) => ({
      userId: row.userId,
      fullName: names.get(row.userId) ?? '—',
      source: row.source,
      status: row.status,
    })),
  };
}

import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, ilike, inArray, lt, type SQL, sql } from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { DbContext } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  type ApprovalInstanceRow,
  type ApprovalRequestType,
  type ApprovalStatus,
  approvalActions,
  approvalAssignees,
  approvalFlows,
  approvalInstances,
  users,
} from '../../db/schema';
import type { PermissionCode } from '../../iam/access/permission-catalog';
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { ApprovalEngineService } from '../engine/approval-engine.service';
import type { ApprovalCard, ApprovalInstanceSummary } from '../engine/contract';
import {
  ApprovalDetailService,
  type ApprovalViewer,
  type PersonRef,
  type ViewerRelation,
} from '../instances/approval-detail.service';

export interface InboxItem {
  readonly id: string;
  readonly requestType: ApprovalRequestType;
  readonly requestId: string;
  readonly status: ApprovalStatus;
  readonly step: number | null;
  readonly totalSteps: number;
  readonly requester: PersonRef;
  readonly card: ApprovalCard;
  readonly submittedAt: string;
  readonly stepStartedAt: string | null;
  readonly decidedAt: string | null;
  readonly needsAssignment: boolean;
  readonly pendingApprovers: ApprovalInstanceSummary['pendingApprovers'];
  readonly myAction: {
    action: 'approve' | 'reject';
    step: number;
    reason: string | null;
    actedAt: string;
  } | null;
}

/**
 * The approvals inbox (APR-02): "Menunggu" (my pending steps, oldest first), "Riwayat" (my
 * decisions, newest first), "Semua" (every instance, for `approvals.request.read`), "Pengajuan"
 * (my own requests), the counts and `canApprove`. Cards come from one `describe` call per request
 * type and page. Runs in the request's tenant transaction, except the self summary.
 */
@Injectable()
export class ApprovalInboxService {
  constructor(
    private readonly db: DbContext,
    private readonly details: ApprovalDetailService,
    private readonly engine: ApprovalEngineService,
    private readonly employees: EmployeeReader,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly openable: OpenableCompanies,
  ) {}

  async summary(companyId: string, viewer: ApprovalViewer, permissions: readonly PermissionCode[]) {
    const rows = await this.db
      .requireTransaction()
      .select({ requestType: approvalInstances.requestType, value: count() })
      .from(approvalAssignees)
      .innerJoin(
        approvalInstances,
        and(
          eq(approvalInstances.companyId, approvalAssignees.companyId),
          eq(approvalInstances.id, approvalAssignees.instanceId),
        ),
      )
      .where(
        and(
          eq(approvalAssignees.companyId, companyId),
          eq(approvalAssignees.userId, viewer.userId),
          eq(approvalAssignees.status, 'pending'),
          eq(approvalInstances.status, 'pending'),
        ),
      )
      .groupBy(approvalInstances.requestType);
    const byType = rows
      .map((row) => ({ requestType: row.requestType, count: row.value }))
      .sort((a, b) => a.requestType.localeCompare(b.requestType));
    return {
      pending: byType.reduce((sum, row) => sum + row.count, 0),
      byType,
      canApprove: await this.canApprove(companyId, viewer.userId, permissions),
    };
  }

  /**
   * Whether the "Persetujuan" tab shows (APR-02): any assignee row of the user, active direct
   * reports, a role, position or named-user slot used by a flow step, or `approvals.request.read`.
   */
  async canApprove(
    companyId: string,
    userId: string,
    permissions: readonly PermissionCode[],
  ): Promise<boolean> {
    if (permissions.includes('approvals.request.read')) {
      return true;
    }
    const tx = this.db.requireTransaction();
    const [assignee] = await tx
      .select({ id: approvalAssignees.id })
      .from(approvalAssignees)
      .where(and(eq(approvalAssignees.companyId, companyId), eq(approvalAssignees.userId, userId)))
      .limit(1);
    if (assignee !== undefined) {
      return true;
    }
    const employeeId = (await this.employees.activeEmployeeIdsByUser(companyId, [userId])).get(
      userId,
    );
    if (
      employeeId !== undefined &&
      (await this.employees.hasActiveReports(companyId, employeeId))
    ) {
      return true;
    }
    const flows = await tx
      .select({ steps: approvalFlows.steps })
      .from(approvalFlows)
      .where(eq(approvalFlows.companyId, companyId));
    const resolvers = flows.flatMap((flow) => flow.steps.map((step) => step.resolver));
    if (resolvers.some((resolver) => resolver.type === 'user' && resolver.userId === userId)) {
      return true;
    }
    const roles = new Set(
      (await this.companyRoles.rolesOf(userId, companyId)).map((row) => row.code),
    );
    if (resolvers.some((resolver) => resolver.type === 'role' && roles.has(resolver.role))) {
      return true;
    }
    const today = await this.employees.today(companyId);
    for (const resolver of resolvers) {
      if (
        resolver.type === 'position' &&
        (
          await this.employees.positionHolderUserIds(companyId, resolver.positionId, today)
        ).includes(userId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** "Menunggu" (oldest first) or "Riwayat" (newest first) of the viewer. */
  async inbox(
    companyId: string,
    viewer: ApprovalViewer,
    query: {
      view: 'pending' | 'decided';
      requestType?: ApprovalRequestType | undefined;
      q?: string | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ data: InboxItem[]; nextCursor: string | null }> {
    const tx = this.db.requireTransaction();
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const filters = this.filters(companyId, query);
    if (query.view === 'pending') {
      const rows = await tx
        .select({ instance: approvalInstances })
        .from(approvalAssignees)
        .innerJoin(
          approvalInstances,
          and(
            eq(approvalInstances.companyId, approvalAssignees.companyId),
            eq(approvalInstances.id, approvalAssignees.instanceId),
          ),
        )
        .innerJoin(users, eq(users.id, approvalInstances.requesterUserId))
        .where(
          and(
            eq(approvalAssignees.companyId, companyId),
            eq(approvalAssignees.userId, viewer.userId),
            eq(approvalAssignees.status, 'pending'),
            eq(approvalInstances.status, 'pending'),
            ...filters,
            after === undefined
              ? undefined
              : sql`(${approvalInstances.stepStartedAt}, ${approvalInstances.id}) > (${after[0]}::timestamptz, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(asc(approvalInstances.stepStartedAt), asc(approvalInstances.id))
        .limit(query.limit + 1);
      const page = toPage(rows, query.limit, (row) => [
        row.instance.stepStartedAt?.toISOString() ?? '1970-01-01T00:00:00.000Z',
        row.instance.id,
      ]);
      return {
        data: await this.items(
          companyId,
          viewer,
          'approver',
          page.data.map((row) => ({ instance: row.instance, myAction: null })),
        ),
        nextCursor: page.nextCursor,
      };
    }
    const rows = await tx
      .select({ instance: approvalInstances, action: approvalActions })
      .from(approvalActions)
      .innerJoin(
        approvalInstances,
        and(
          eq(approvalInstances.companyId, approvalActions.companyId),
          eq(approvalInstances.id, approvalActions.instanceId),
        ),
      )
      .innerJoin(users, eq(users.id, approvalInstances.requesterUserId))
      .where(
        and(
          eq(approvalActions.companyId, companyId),
          eq(approvalActions.actorUserId, viewer.userId),
          inArray(approvalActions.action, ['approve', 'reject']),
          ...filters,
          after === undefined
            ? undefined
            : sql`(${approvalActions.actedAt}, ${approvalActions.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
        ),
      )
      .orderBy(desc(approvalActions.actedAt), desc(approvalActions.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [
      row.action.actedAt.toISOString(),
      row.action.id,
    ]);
    return {
      data: await this.items(
        companyId,
        viewer,
        'approver',
        page.data.map((row) => ({
          instance: row.instance,
          myAction: {
            action: row.action.action === 'reject' ? 'reject' : 'approve',
            step: row.action.step ?? 0,
            reason: row.action.reason,
            actedAt: row.action.actedAt.toISOString(),
          },
        })),
      ),
      nextCursor: page.nextCursor,
    };
  }

  /** "Pengajuan": the viewer's own requests in this company, newest first. */
  async mine(
    companyId: string,
    viewer: ApprovalViewer,
    query: {
      requestType?: ApprovalRequestType | undefined;
      status?: ApprovalStatus | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ data: InboxItem[]; nextCursor: string | null }> {
    return this.instances(companyId, viewer, 'requester', query, [
      eq(approvalInstances.requesterUserId, viewer.userId),
    ]);
  }

  /** "Semua": every instance of the company (`approvals.request.read`), newest first. */
  async all(
    companyId: string,
    viewer: ApprovalViewer,
    query: {
      requestType?: ApprovalRequestType | undefined;
      status?: ApprovalStatus | undefined;
      requesterEmployeeId?: string | undefined;
      waitingDays?: number | undefined;
      needsAssignment?: boolean | undefined;
      limit: number;
      cursor?: string | undefined;
    },
    now: Date = new Date(),
  ): Promise<{ data: InboxItem[]; nextCursor: string | null }> {
    const extra: (SQL | undefined)[] = [
      query.requesterEmployeeId === undefined
        ? undefined
        : eq(approvalInstances.requesterEmployeeId, query.requesterEmployeeId),
      query.needsAssignment === undefined
        ? undefined
        : eq(approvalInstances.needsAssignment, query.needsAssignment),
      query.waitingDays === undefined
        ? undefined
        : and(
            eq(approvalInstances.status, 'pending'),
            lt(
              approvalInstances.stepStartedAt,
              new Date(now.getTime() - query.waitingDays * 24 * 3600_000),
            ),
          ),
    ];
    return this.instances(companyId, viewer, 'admin', query, extra);
  }

  /**
   * The user's pending steps per company, read in the self context through `self_read` on
   * `approval_assignees`, for the companies they can still open (the company switcher).
   */
  async selfSummary(userId: string): Promise<{ companyId: string; pending: number }[]> {
    const own = await this.openable.ofUser(userId);
    const openable = new Set(own.companies.map((item) => item.company.id));
    const rows = await this.db.withSelf((tx) =>
      tx
        .select({ companyId: approvalAssignees.companyId, value: count() })
        .from(approvalAssignees)
        .where(and(eq(approvalAssignees.userId, userId), eq(approvalAssignees.status, 'pending')))
        .groupBy(approvalAssignees.companyId),
    );
    return rows
      .filter((row) => openable.has(row.companyId))
      .map((row) => ({ companyId: row.companyId, pending: row.value }))
      .sort((a, b) => a.companyId.localeCompare(b.companyId));
  }

  private async instances(
    companyId: string,
    viewer: ApprovalViewer,
    relation: ViewerRelation,
    query: {
      requestType?: ApprovalRequestType | undefined;
      status?: ApprovalStatus | undefined;
      limit: number;
      cursor?: string | undefined;
    },
    extra: readonly (SQL | undefined)[],
  ): Promise<{ data: InboxItem[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const rows = await this.db
      .requireTransaction()
      .select({ instance: approvalInstances })
      .from(approvalInstances)
      .where(
        and(
          eq(approvalInstances.companyId, companyId),
          query.requestType === undefined
            ? undefined
            : eq(approvalInstances.requestType, query.requestType),
          query.status === undefined ? undefined : eq(approvalInstances.status, query.status),
          ...extra,
          after === undefined
            ? undefined
            : sql`(${approvalInstances.submittedAt}, ${approvalInstances.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
        ),
      )
      .orderBy(desc(approvalInstances.submittedAt), desc(approvalInstances.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [
      row.instance.submittedAt.toISOString(),
      row.instance.id,
    ]);
    return {
      data: await this.items(
        companyId,
        viewer,
        relation,
        page.data.map((row) => ({ instance: row.instance, myAction: null })),
      ),
      nextCursor: page.nextCursor,
    };
  }

  private filters(
    companyId: string,
    query: { requestType?: ApprovalRequestType | undefined; q?: string | undefined },
  ): (SQL | undefined)[] {
    const term = query.q?.trim();
    return [
      eq(approvalInstances.companyId, companyId),
      query.requestType === undefined
        ? undefined
        : eq(approvalInstances.requestType, query.requestType),
      term === undefined || term === ''
        ? undefined
        : ilike(users.fullName, `%${escapeLike(term)}%`),
    ];
  }

  /** Builds the page's items: one `describe` per request type, cards for every row. */
  private async items(
    companyId: string,
    viewer: ApprovalViewer,
    relation: ViewerRelation,
    rows: readonly { instance: ApprovalInstanceRow; myAction: InboxItem['myAction'] }[],
  ): Promise<InboxItem[]> {
    const byType = new Map<ApprovalRequestType, string[]>();
    for (const row of rows) {
      byType.set(row.instance.requestType, [
        ...(byType.get(row.instance.requestType) ?? []),
        row.instance.requestId,
      ]);
    }
    const cards = new Map<string, ApprovalCard>();
    for (const [type, ids] of byType) {
      for (const [id, card] of await this.details.cards(
        companyId,
        type,
        [...new Set(ids)],
        viewer,
        relation,
      )) {
        cards.set(`${type}:${id}`, card);
      }
    }
    const people = await this.details.people(companyId, [
      ...new Set(rows.map((row) => row.instance.requesterEmployeeId)),
    ]);
    const summaries = await this.engine.summaries(rows.map((row) => row.instance.id));
    return rows.map(({ instance, myAction }) => ({
      id: instance.id,
      requestType: instance.requestType,
      requestId: instance.requestId,
      status: instance.status,
      step: instance.currentStep,
      totalSteps: instance.steps.length,
      requester: people.get(instance.requesterEmployeeId) ?? {
        userId: instance.requesterUserId,
        employeeId: instance.requesterEmployeeId,
        fullName: '—',
        avatarUrl: null,
        positionTitle: null,
      },
      card: cards.get(`${instance.requestType}:${instance.requestId}`) ?? {
        title: '—',
        subtitle: null,
        period: null,
        link: '',
        facts: [],
        requestStatus: null,
      },
      submittedAt: instance.submittedAt.toISOString(),
      stepStartedAt: instance.stepStartedAt?.toISOString() ?? null,
      decidedAt: instance.decidedAt?.toISOString() ?? null,
      needsAssignment: instance.needsAssignment,
      pendingApprovers: summaries.get(instance.id)?.pendingApprovers ?? [],
      myAction,
    }));
  }
}

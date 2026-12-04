import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { ApprovalEngineService } from '../../approvals/engine/approval-engine.service';
import type { ApprovalInstanceSummary } from '../../approvals/engine/contract';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  employees,
  type LeaveCancellationRow,
  type LeaveRequestRow,
  type LeaveRequestStatus,
  leaveCancellations,
  leaveRequestDays,
  leaveRequests,
  leaveTypes,
  users,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { FilesService } from '../../platform/storage/files.service';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { round2 } from '../ledger/ledger-rules';
import { eligibilityDate } from '../policies/policy-rules';
import { LeaveTypesService } from '../types/leave-types.service';
import { ruleLine } from '../types/rule-line';
import { type RequestRelation, requestRelation } from './request-relation';

export interface LeaveRequestListQuery {
  readonly employeeId?: string | undefined;
  readonly status?: LeaveRequestStatus | undefined;
  /** Requests with a date in this calendar year. */
  readonly year?: number | undefined;
  readonly leaveTypeId?: string | undefined;
  /** Requests ending on or after this date. */
  readonly from?: string | undefined;
  /** LEV-08: requests starting on or before this date (with `from`: overlapping the period). */
  readonly to?: string | undefined;
  /** LEV-08: requests of employees of this department. */
  readonly departmentId?: string | undefined;
  readonly origin?: 'self' | 'hr' | undefined;
  /** LEV-08: the employee's name or number. */
  readonly q?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** Request creation times in milliseconds, so the cursor (an ISO instant) compares exactly. */
const createdMs = sql`date_trunc('milliseconds', ${leaveRequests.createdAt})`;

/**
 * Leave request views (LEV-04 to LEV-07): who may read a request (the requester, the approvers of
 * its instances, or `leave.record.read`), its detail and list rows, and the types an employee can
 * request. Runs in the request's tenant transaction.
 */
@Injectable()
export class LeaveRequestViews {
  constructor(
    private readonly db: DbContext,
    private readonly engine: ApprovalEngineService,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly files: FilesService,
    private readonly ledger: LeaveLedgerService,
    private readonly types: LeaveTypesService,
  ) {}

  /** The viewer's relation, or `404` when they may not read it. */
  async requireVisible(companyId: string, request: LeaveRequestRow): Promise<RequestRelation> {
    const relation = (await this.relations(companyId, [request])).get(request.id);
    if (relation === undefined) {
      throw notFoundProblem('No such leave request.');
    }
    return relation;
  }

  /**
   * The viewer's relation to each request they may read ({@link requestRelation}); the others are
   * left out. The detail's access check and the LEV-07 `canOpen` both use it, with one query for
   * the requesters, one for the cancellations and one for the approval participants
   * (`ApprovalEngine.participantIn`), whatever the number of requests.
   */
  async relations(
    companyId: string,
    requests: readonly Pick<LeaveRequestRow, 'id' | 'employeeId' | 'approvalInstanceId'>[],
  ): Promise<ReadonlyMap<string, RequestRelation>> {
    if (requests.length === 0) {
      return new Map();
    }
    const userId = currentUserId();
    const requesters =
      userId === null
        ? []
        : await this.employees.rowsByIds(companyId, [
            ...new Set(requests.map((request) => request.employeeId)),
          ]);
    const own = new Set(
      requesters.filter((employee) => employee.userId === userId).map((employee) => employee.id),
    );
    const instancesOf = new Map<string, string[]>(
      requests.map((request) => [
        request.id,
        request.approvalInstanceId === null ? [] : [request.approvalInstanceId],
      ]),
    );
    for (const cancellation of await this.cancellations(
      companyId,
      requests.map((request) => request.id),
    )) {
      if (cancellation.approvalInstanceId !== null) {
        instancesOf.get(cancellation.leaveRequestId)?.push(cancellation.approvalInstanceId);
      }
    }
    const participating =
      userId === null
        ? new Set<string>()
        : await this.engine.participantIn([...instancesOf.values()].flat(), userId);
    const readAll = this.canReadAll();
    const result = new Map<string, RequestRelation>();
    for (const request of requests) {
      const relation = requestRelation({
        requester: own.has(request.employeeId),
        participant: (instancesOf.get(request.id) ?? []).some((id) => participating.has(id)),
        readAll,
      });
      if (relation !== null) {
        result.set(request.id, relation);
      }
    }
    return result;
  }

  canReadAll(): boolean {
    return currentRequestContext()?.tenant?.permissions.company.has('leave.record.read') === true;
  }

  canManage(): boolean {
    return (
      currentRequestContext()?.tenant?.permissions.company.has('leave.request.manage') === true
    );
  }

  /** A page of list rows, newest first (LEV-06 "Pengajuan cuti", LEV-08 "Pengajuan"). */
  async list(companyId: string, query: LeaveRequestListQuery) {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const rows = await this.db
      .requireTransaction()
      .select()
      .from(leaveRequests)
      .where(
        and(
          ...this.listConditions(companyId, query),
          after === undefined
            ? undefined
            : sql`(${createdMs}, ${leaveRequests.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
        ),
      )
      .orderBy(desc(createdMs), desc(leaveRequests.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [row.createdAt.toISOString(), row.id]);
    return { data: await this.rows(companyId, page.data), nextCursor: page.nextCursor };
  }

  /** How many requests match the filters (the LEV-08 export limit). */
  async count(companyId: string, query: Omit<LeaveRequestListQuery, 'limit' | 'cursor'>) {
    const [row] = await this.db
      .requireTransaction()
      .select({ total: count() })
      .from(leaveRequests)
      .where(and(...this.listConditions(companyId, query)));
    return row?.total ?? 0;
  }

  /** The filters of {@link list} (LEV-08's export reuses them). */
  listConditions(
    companyId: string,
    query: Omit<LeaveRequestListQuery, 'limit' | 'cursor'>,
  ): (SQL | undefined)[] {
    const year = query.year === undefined ? undefined : String(query.year).padStart(4, '0');
    const needle = query.q?.trim();
    const byEmployee =
      query.departmentId === undefined && (needle === undefined || needle === '')
        ? undefined
        : inArray(
            leaveRequests.employeeId,
            this.db
              .requireTransaction()
              .select({ id: employees.id })
              .from(employees)
              .innerJoin(users, eq(users.id, employees.userId))
              .where(
                and(
                  eq(employees.companyId, companyId),
                  query.departmentId === undefined
                    ? undefined
                    : eq(employees.departmentId, query.departmentId),
                  needle === undefined || needle === ''
                    ? undefined
                    : or(
                        ilike(users.fullName, `%${escapeLike(needle)}%`),
                        ilike(employees.employeeNo, `%${escapeLike(needle)}%`),
                      ),
                ),
              ),
          );
    return [
      eq(leaveRequests.companyId, companyId),
      query.employeeId === undefined ? undefined : eq(leaveRequests.employeeId, query.employeeId),
      query.status === undefined ? undefined : eq(leaveRequests.status, query.status),
      query.leaveTypeId === undefined
        ? undefined
        : eq(leaveRequests.leaveTypeId, query.leaveTypeId),
      year === undefined
        ? undefined
        : and(
            lte(leaveRequests.startDate, `${year}-12-31`),
            gte(leaveRequests.endDate, `${year}-01-01`),
          ),
      query.from === undefined ? undefined : gte(leaveRequests.endDate, query.from),
      query.to === undefined ? undefined : lte(leaveRequests.startDate, query.to),
      query.origin === undefined ? undefined : eq(leaveRequests.origin, query.origin),
      byEmployee,
    ];
  }

  /** List rows: the request with its type, employee, approval summary and attachment name. */
  async rows(companyId: string, requests: readonly LeaveRequestRow[]) {
    if (requests.length === 0) {
      return [];
    }
    const types = await this.db
      .requireTransaction()
      .select()
      .from(leaveTypes)
      .where(
        and(
          eq(leaveTypes.companyId, companyId),
          inArray(leaveTypes.id, [...new Set(requests.map((r) => r.leaveTypeId))]),
        ),
      );
    const employees = await this.employees.rowsByIds(companyId, [
      ...new Set(
        requests.flatMap((r) => [
          r.employeeId,
          ...(r.handoverEmployeeId === null ? [] : [r.handoverEmployeeId]),
        ]),
      ),
    ]);
    const people = new Map(
      (await this.users.findMany(employees.map((row) => row.userId))).map((row) => [
        row.id,
        row.fullName,
      ]),
    );
    const nameOf = (employeeId: string) => {
      const row = employees.find((item) => item.id === employeeId);
      return row === undefined ? '—' : (people.get(row.userId) ?? '—');
    };
    const summaries = await this.engine.summaries(
      requests.flatMap((r) => (r.approvalInstanceId === null ? [] : [r.approvalInstanceId])),
    );
    const result = [];
    for (const request of requests) {
      const type = types.find((item) => item.id === request.leaveTypeId);
      const file =
        request.attachmentFileId === null
          ? undefined
          : await this.files.findInCompany(companyId, request.attachmentFileId);
      result.push({
        id: request.id,
        employee: { id: request.employeeId, fullName: nameOf(request.employeeId) },
        leaveType: {
          id: request.leaveTypeId,
          code: type?.code ?? '',
          name: type?.name ?? '',
          color: type?.color ?? 'gray',
          category: type?.category ?? 'other',
        },
        startDate: request.startDate,
        endDate: request.endDate,
        halfDayPart: request.halfDayPart,
        daysCount: request.daysCount,
        reason: request.reason,
        status: request.status,
        origin: request.origin,
        attachment:
          file === undefined ? null : { fileName: file.originalName, mimeType: file.mimeType },
        handover:
          request.handoverEmployeeId === null
            ? null
            : {
                employeeId: request.handoverEmployeeId,
                fullName: nameOf(request.handoverEmployeeId),
              },
        approval:
          request.approvalInstanceId === null
            ? null
            : summaryView(summaries.get(request.approvalInstanceId)),
        decidedAt: request.decidedAt?.toISOString() ?? null,
        decisionNote: request.decisionNote,
        cancelledAt: request.cancelledAt?.toISOString() ?? null,
        cancelKind: request.cancelKind,
        cancelReason: request.cancelReason,
        createdAt: request.createdAt.toISOString(),
      });
    }
    return result;
  }

  async detail(companyId: string, request: LeaveRequestRow) {
    const relation = await this.requireVisible(companyId, request);
    const [row] = await this.rows(companyId, [request]);
    if (row === undefined) {
      throw notFoundProblem('No such leave request.');
    }
    const days = await this.db
      .requireTransaction()
      .select()
      .from(leaveRequestDays)
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.leaveRequestId, request.id),
        ),
      )
      .orderBy(asc(leaveRequestDays.date));
    const ledgerRows = await this.ledger.rowsOfRequest(companyId, request.id);
    const periods = new Map<string, number>();
    if (ledgerRows.length > 0) {
      for (const entry of ledgerRows) {
        periods.set(entry.periodStart, round2((periods.get(entry.periodStart) ?? 0) + entry.days));
      }
    } else if (request.status === 'pending') {
      for (const day of days.filter((item) => item.active)) {
        periods.set(day.periodStart, round2((periods.get(day.periodStart) ?? 0) - day.amount));
      }
    }
    const [latest] = await this.cancellations(companyId, [request.id]);
    const cancellation = latest === undefined ? null : await this.cancellationView(latest);
    const own = relation === 'requester';
    return {
      ...row,
      days: days.map((day) => ({
        date: day.date,
        portion: day.portion,
        amount: day.amount,
        periodStart: day.periodStart,
        active: day.active,
        freedReason: day.freedReason,
      })),
      periods: [...periods].map(([periodStart, net]) => ({ periodStart, days: net })),
      cancellation,
      can: {
        withdraw: own && request.status === 'pending' && request.origin === 'self',
        requestCancellation:
          own && request.status === 'approved' && cancellation?.status !== 'pending',
        withdrawCancellation: own && cancellation?.status === 'pending',
        replaceAttachment: own && request.status === 'pending',
        hrCancel:
          this.canManage() && (request.status === 'pending' || request.status === 'approved'),
      },
    };
  }

  async cancellationView(row: LeaveCancellationRow) {
    const summaries = await this.engine.summaries(
      row.approvalInstanceId === null ? [] : [row.approvalInstanceId],
    );
    return {
      id: row.id,
      leaveRequestId: row.leaveRequestId,
      reason: row.reason,
      status: row.status,
      approval:
        row.approvalInstanceId === null ? null : summaryView(summaries.get(row.approvalInstanceId)),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decisionNote: row.decisionNote,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /** The types the signed-in employee can request (LEV-04 `/me/leave/types`). */
  async myTypes(
    companyId: string,
    employee: { joinDate: string; employmentType: string },
    today: string,
  ) {
    const types = await this.types.list(companyId, { includeArchived: false });
    return types
      .filter(
        (type) =>
          type.policy.selfService &&
          (type.policy.eligibleEmploymentTypes as string[]).includes(employee.employmentType),
      )
      .map((type) => {
        const eligibleFrom = eligibilityDate(employee.joinDate, type.policy.eligibilityMonths);
        return {
          id: type.id,
          code: type.code,
          name: type.name,
          category: type.category,
          color: type.color,
          description: type.description,
          paid: type.paid,
          eligible: eligibleFrom <= today,
          eligibleFrom,
          ruleLine: ruleLine(type.policy, 'id'),
          rules: {
            counting: type.policy.counting,
            tracksBalance: type.policy.tracksBalance,
            allowHalfDay: type.policy.allowHalfDay,
            minNoticeDays: type.policy.minNoticeDays,
            maxBackdateDays: type.policy.maxBackdateDays,
            maxDaysPerRequest: type.policy.maxDaysPerRequest,
            periodLimitDays: type.policy.periodLimitDays,
            periodLimitUnit: type.policy.periodLimitUnit,
            attachmentMode: type.policy.attachmentMode,
            attachmentRequiredFromDays: type.policy.attachmentRequiredFromDays,
            eligibleGender: type.policy.eligibleGender,
          },
        };
      });
  }

  private cancellations(companyId: string, requestIds: readonly string[]) {
    return this.db
      .requireTransaction()
      .select()
      .from(leaveCancellations)
      .where(
        and(
          eq(leaveCancellations.companyId, companyId),
          inArray(leaveCancellations.leaveRequestId, [...requestIds]),
        ),
      )
      .orderBy(asc(leaveCancellations.createdAt))
      .then((rows) => rows.reverse());
  }
}

function summaryView(summary: ApprovalInstanceSummary | undefined) {
  return summary === undefined
    ? null
    : {
        id: summary.id,
        status: summary.status,
        currentStep: summary.currentStep,
        totalSteps: summary.totalSteps,
        pendingApprovers: summary.pendingApprovers,
        needsAssignment: summary.needsAssignment,
      };
}

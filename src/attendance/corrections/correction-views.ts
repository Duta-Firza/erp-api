import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, ilike, inArray, lte, or, type SQL, sql } from 'drizzle-orm';
import {
  APPROVAL_ENGINE,
  type ApprovalEngine,
  type ApprovalInstanceSummary,
} from '../../approvals/engine/contract';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  type AttendanceCorrectionRow,
  type AttendanceCorrectionStatus,
  attendanceCorrections,
  attendanceEvents,
  type CorrectionDaySummary,
  type EmployeeRow,
  employees,
  type Locale,
  users,
} from '../../db/schema';
import { isGranted } from '../../iam/access/permission-resolution';
import { UsersService } from '../../iam/users/users.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { FilesService } from '../../platform/storage/files.service';
import { addMonths, periodProblem } from '../reports/report-rules';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { addDays } from '../time/local-time';
import { CorrectionEvaluator } from './correction-evaluator';
import { changeSummary, inWindow, monthOf, type VoidedEventFact } from './correction-rules';

export type CorrectionRelation = 'requester' | 'approver' | 'admin';

export interface CorrectionListQuery {
  readonly status?: AttendanceCorrectionStatus | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

const EMPTY_DAY: CorrectionDaySummary = {
  status: null,
  workedMinutes: 0,
  lateMinutes: 0,
  events: [],
};

/**
 * Attendance correction views (ATT-12): who may read a correction (the requester, the approvers of
 * its instance, or `attendance.record.read`; anyone else gets `404`), its list rows and detail,
 * the lists, and the correction state of a day for the day details. Runs in the request's tenant
 * transaction.
 */
@Injectable()
export class AttendanceCorrectionViews {
  constructor(
    private readonly db: DbContext,
    private readonly employees: EmployeeReader,
    private readonly users: UsersService,
    private readonly files: FilesService,
    private readonly timezones: AttendanceTimezone,
    private readonly evaluator: CorrectionEvaluator,
    @Inject(APPROVAL_ENGINE) private readonly engine: ApprovalEngine,
  ) {}

  canReadAll(): boolean {
    const permissions = currentRequestContext()?.tenant?.permissions;
    return permissions !== undefined && isGranted(permissions, 'attendance.record.read', true);
  }

  canRequest(): boolean {
    const permissions = currentRequestContext()?.tenant?.permissions;
    return (
      permissions !== undefined && isGranted(permissions, 'attendance.correction.create', true)
    );
  }

  /** The viewer's relation to a correction, or `404` when they may not read it. */
  async requireVisible(
    companyId: string,
    correction: AttendanceCorrectionRow,
  ): Promise<CorrectionRelation> {
    const userId = currentUserId() ?? '';
    const [employee] = await this.employees.rowsByIds(companyId, [correction.employeeId]);
    if (employee?.userId === userId) {
      return 'requester';
    }
    if (
      correction.approvalInstanceId !== null &&
      (await this.engine.isParticipant(correction.approvalInstanceId, userId))
    ) {
      return 'approver';
    }
    if (this.canReadAll()) {
      return 'admin';
    }
    throw notFoundProblem('No such attendance correction.');
  }

  /** The viewer's language (`users.locale`). */
  async viewerLocale(): Promise<Locale> {
    const userId = currentUserId();
    return (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
  }

  /** List rows: the correction with its employee, changes, summary text and approval. */
  async rows(companyId: string, corrections: readonly AttendanceCorrectionRow[], locale: Locale) {
    if (corrections.length === 0) {
      return [];
    }
    const employeeRows = await this.employees.rowsByIds(companyId, [
      ...new Set(corrections.map((row) => row.employeeId)),
    ]);
    const people = new Map(
      (
        await this.users.findMany([
          ...employeeRows.map((row) => row.userId),
          ...corrections.flatMap((row) => (row.decidedBy === null ? [] : [row.decidedBy])),
        ])
      ).map((user) => [user.id, user.fullName]),
    );
    const voided = await this.voidedEvents(companyId, corrections);
    const summaries = await this.engine.summaries(
      corrections.flatMap((row) =>
        row.approvalInstanceId === null ? [] : [row.approvalInstanceId],
      ),
    );
    const result = [];
    for (const correction of corrections) {
      const employee = employeeRows.find((row) => row.id === correction.employeeId);
      const file =
        correction.attachmentFileId === null
          ? undefined
          : await this.files.findInCompany(companyId, correction.attachmentFileId);
      result.push({
        id: correction.id,
        employee: {
          id: correction.employeeId,
          fullName: employee === undefined ? '—' : (people.get(employee.userId) ?? '—'),
          employeeNo: employee?.employeeNo ?? '',
        },
        date: correction.localDate,
        timezone: correction.timezone,
        changes: correction.changes.map((change) => {
          if (change.action === 'add') {
            return { ...change };
          }
          const event = voided.get(change.eventId);
          return {
            action: 'void' as const,
            eventId: change.eventId,
            event:
              event === undefined
                ? null
                : { kind: event.kind, occurredAt: event.occurredAt.toISOString() },
          };
        }),
        changeSummary: changeSummary(correction.changes, voided, locale),
        reason: correction.reason,
        status: correction.status,
        origin: correction.origin,
        attachment:
          file === undefined ? null : { fileName: file.originalName, mimeType: file.mimeType },
        approval:
          correction.approvalInstanceId === null
            ? null
            : summaryView(summaries.get(correction.approvalInstanceId)),
        decidedAt: correction.decidedAt?.toISOString() ?? null,
        decidedBy:
          correction.decidedBy === null
            ? null
            : { userId: correction.decidedBy, fullName: people.get(correction.decidedBy) ?? '—' },
        decisionNote: correction.decisionNote,
        appliedAt: correction.appliedAt?.toISOString() ?? null,
        cancelledAt: correction.cancelledAt?.toISOString() ?? null,
        createdAt: correction.createdAt.toISOString(),
      });
    }
    return result;
  }

  /** The detail, for whoever may read it (`relation` when the caller has already decided). */
  async detail(
    companyId: string,
    correction: AttendanceCorrectionRow,
    relation?: CorrectionRelation,
  ) {
    const viewer = relation ?? (await this.requireVisible(companyId, correction));
    const [row] = await this.rows(companyId, [correction], await this.viewerLocale());
    if (row === undefined) {
      throw notFoundProblem('No such attendance correction.');
    }
    return {
      ...row,
      before: correction.daySummary?.before ?? EMPTY_DAY,
      after: correction.daySummary?.after ?? EMPTY_DAY,
      can: {
        withdraw:
          viewer === 'requester' && correction.status === 'pending' && correction.origin === 'self',
      },
    };
  }

  /** The signed-in user's corrections here (the active employment, else the latest ended one). */
  async listOwn(companyId: string, query: CorrectionListQuery & { month?: string | undefined }) {
    const employeeId = await this.employees.ownId(companyId);
    if (employeeId === undefined) {
      throw notAnEmployeeProblem();
    }
    const month = query.month === undefined ? undefined : monthOf(`${query.month}-01`);
    return this.list(companyId, query, [
      eq(attendanceCorrections.employeeId, employeeId),
      month === undefined ? undefined : gte(attendanceCorrections.localDate, month.from),
      month === undefined ? undefined : lte(attendanceCorrections.localDate, month.to),
    ]);
  }

  /** Every correction of the company (HR), over at most 3 months of corrected days. */
  async listAll(
    companyId: string,
    query: CorrectionListQuery & {
      from?: string | undefined;
      to?: string | undefined;
      departmentId?: string | undefined;
      q?: string | undefined;
    },
  ) {
    const to = query.to ?? (await this.timezones.companyToday(companyId));
    const from = query.from ?? addDays(addMonths(to, -3), 1);
    const problem = periodProblem('recap', from, to);
    if (problem === 'DATE_RANGE_INVALID') {
      throw fieldProblem(problem, 'from', 'The period ends before it starts.');
    }
    if (problem === 'DATE_RANGE_TOO_LONG') {
      throw fieldProblem(problem, 'to', 'The period covers at most 3 months.');
    }
    const needle = query.q?.trim();
    const filtered = query.departmentId !== undefined || (needle !== undefined && needle !== '');
    const people = filtered
      ? await this.db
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
          )
      : undefined;
    if (people !== undefined && people.length === 0) {
      return { data: [], nextCursor: null };
    }
    return this.list(companyId, query, [
      gte(attendanceCorrections.localDate, from),
      lte(attendanceCorrections.localDate, to),
      people === undefined
        ? undefined
        : inArray(
            attendanceCorrections.employeeId,
            people.map((row) => row.id),
          ),
    ]);
  }

  /**
   * The correction state of a day (ATT-08 and ATT-09 day details): the pending correction, else the
   * latest one; and whether the signed-in employee may ask for one (their own day, an active
   * employment, inside the window, nothing pending).
   */
  async dayState(companyId: string, employee: EmployeeRow, date: string, now: Date = new Date()) {
    const rows = await this.db
      .requireTransaction()
      .select({
        id: attendanceCorrections.id,
        status: attendanceCorrections.status,
      })
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          eq(attendanceCorrections.employeeId, employee.id),
          eq(attendanceCorrections.localDate, date),
        ),
      )
      .orderBy(desc(attendanceCorrections.createdAt), desc(attendanceCorrections.id));
    const correction = rows.find((row) => row.status === 'pending') ?? rows[0] ?? null;
    const own = employee.userId === currentUserId() && employee.status === 'active';
    const canRequestCorrection =
      own &&
      this.canRequest() &&
      correction?.status !== 'pending' &&
      inWindow(date, await this.evaluator.windowOf(companyId, employee, now));
    return { correction, canRequestCorrection };
  }

  private async list(
    companyId: string,
    query: CorrectionListQuery,
    conditions: (SQL | undefined)[],
  ) {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const rows = await this.db
      .requireTransaction()
      .select()
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          query.status === undefined ? undefined : eq(attendanceCorrections.status, query.status),
          ...conditions,
          after === undefined
            ? undefined
            : sql`(${attendanceCorrections.createdAt}, ${attendanceCorrections.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
        ),
      )
      .orderBy(desc(attendanceCorrections.createdAt), desc(attendanceCorrections.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [row.createdAt.toISOString(), row.id]);
    return {
      data: await this.rows(companyId, page.data, await this.viewerLocale()),
      nextCursor: page.nextCursor,
    };
  }

  /** The events the corrections void, for the change summaries. */
  async voidedEvents(
    companyId: string,
    corrections: readonly AttendanceCorrectionRow[],
  ): Promise<Map<string, VoidedEventFact>> {
    const ids = [
      ...new Set(
        corrections.flatMap((row) =>
          row.changes.flatMap((change) => (change.action === 'void' ? [change.eventId] : [])),
        ),
      ),
    ];
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .requireTransaction()
      .select({
        id: attendanceEvents.id,
        kind: attendanceEvents.kind,
        occurredAt: attendanceEvents.occurredAt,
        timezone: attendanceEvents.timezone,
      })
      .from(attendanceEvents)
      .where(and(eq(attendanceEvents.companyId, companyId), inArray(attendanceEvents.id, ids)));
    return new Map(rows.map((row) => [row.id, row]));
  }
}

function summaryView(summary: ApprovalInstanceSummary | undefined) {
  return summary === undefined
    ? null
    : {
        id: summary.id,
        requestType: summary.requestType,
        requestId: summary.requestId,
        status: summary.status,
        currentStep: summary.currentStep,
        totalSteps: summary.totalSteps,
        pendingApprovers: summary.pendingApprovers,
        needsAssignment: summary.needsAssignment,
      };
}

function notAnEmployeeProblem(): ProblemException {
  return new ProblemException({
    status: 403,
    code: 'NOT_AN_EMPLOYEE',
    detail: 'You have no employment in this company.',
  });
}

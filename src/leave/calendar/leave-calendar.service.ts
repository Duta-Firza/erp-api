import { Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, lte } from 'drizzle-orm';
import { HolidayCalendar } from '../../attendance/holidays/holiday-calendar';
import { defaultScope, type TeamScope } from '../../attendance/team/team-rules';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { type EmployeeRow, leaveRequestDays, leaveRequests, leaveTypes } from '../../db/schema';
import { forbidden } from '../../iam/access/permission.guard';
import { isGranted } from '../../iam/access/permission-resolution';
import { type DirectoryCardView, DirectoryReader } from '../../people/directory/directory-reader';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { LeaveRequestViews } from '../requests/leave-request-views';
import {
  type CalendarEntry,
  calendarDays,
  calendarRangeProblem,
  MAX_CALENDAR_DAYS,
} from './calendar-rules';

export interface LeaveCalendarQuery {
  readonly from: string;
  readonly to: string;
  readonly scope?: TeamScope | undefined;
  readonly departmentId?: string | undefined;
  readonly leaveTypeId?: string | undefined;
  readonly includePending: boolean;
}

export interface LeaveCalendarView {
  readonly from: string;
  readonly to: string;
  readonly scope: TeamScope;
  readonly holidays: { date: string; name: string }[];
  readonly days: ReturnType<typeof calendarDays>;
}

interface Member {
  readonly employee: EmployeeRow;
  readonly card: DirectoryCardView;
}

/**
 * The team leave calendar (LEV-07): the active days of pending and approved requests in a range,
 * for the viewer's reports (the PPL-03 manager tree, resolved per request, as ATT-09) or the whole
 * company with `leave.record.read`, each with `canOpen` by the detail's own access rule
 * (`LeaveRequestViews.relations`, one batch per response). Runs in the request's tenant
 * transaction.
 */
@Injectable()
export class LeaveCalendarService {
  constructor(
    private readonly db: DbContext,
    private readonly directory: DirectoryReader,
    private readonly employees: EmployeeReader,
    private readonly holidays: HolidayCalendar,
    private readonly requestViews: LeaveRequestViews,
  ) {}

  /** Whether the viewer holds `leave.record.read` in the active company. */
  canReadCompany(): boolean {
    const permissions = currentRequestContext()?.tenant?.permissions;
    return permissions !== undefined && isGranted(permissions, 'leave.record.read', true);
  }

  async calendar(companyId: string, query: LeaveCalendarQuery): Promise<LeaveCalendarView> {
    const problem = calendarRangeProblem(query.from, query.to);
    if (problem === 'DATE_RANGE_INVALID') {
      throw fieldProblem(problem, 'from', 'The range ends before it starts.');
    }
    if (problem === 'DATE_RANGE_TOO_LONG') {
      throw fieldProblem(problem, 'to', `The calendar covers at most ${MAX_CALENDAR_DAYS} days.`);
    }
    const canReadCompany = this.canReadCompany();
    const userId = currentUserId();
    const viewerId =
      userId === null ? undefined : await this.directory.activeEmployeeIdOf(companyId, userId);
    const direct =
      viewerId === undefined || (query.scope !== undefined && query.scope !== 'direct')
        ? []
        : await this.directory.team(companyId, viewerId, 'direct');
    const scope = query.scope ?? defaultScope(direct.length > 0, canReadCompany);
    if (scope === 'company' && !canReadCompany) {
      throw forbidden();
    }
    const team =
      scope === 'company' || viewerId === undefined
        ? []
        : scope === 'direct'
          ? direct
          : await this.directory.team(companyId, viewerId, 'all');
    const days =
      scope !== 'company' && team.length === 0
        ? []
        : await this.activeDays(
            companyId,
            scope === 'company' ? 'all' : team.map((member) => member.employee.id),
            query,
          );
    const members = new Map<string, Member>(
      team.map((member) => [member.employee.id, { employee: member.employee, card: member.card }]),
    );
    if (scope === 'company') {
      const ids = [...new Set(days.map((day) => day.employeeId))];
      const cards = await this.directory.cardsFor(companyId, ids);
      for (const employee of await this.employees.rowsByIds(companyId, ids)) {
        const card = cards.get(employee.id);
        if (card !== undefined) {
          members.set(employee.id, { employee, card });
        }
      }
    }
    const shown = days.filter((day) => {
      const member = members.get(day.employeeId);
      return (
        member !== undefined &&
        (query.departmentId === undefined || member.employee.departmentId === query.departmentId)
      );
    });
    const openable = await this.requestViews.relations(companyId, [
      ...new Map(
        shown.map((day) => [
          day.requestId,
          {
            id: day.requestId,
            employeeId: day.employeeId,
            approvalInstanceId: day.approvalInstanceId,
          },
        ]),
      ).values(),
    ]);
    const entries: CalendarEntry[] = shown.flatMap((day) => {
      const member = members.get(day.employeeId);
      if (member === undefined) {
        return [];
      }
      return [
        {
          date: day.date,
          employee: {
            id: member.employee.id,
            fullName: member.card.fullName,
            avatarUrl: member.card.avatarUrl,
            positionTitle: member.card.primaryPosition?.title ?? null,
          },
          leaveType: { id: day.leaveTypeId, name: day.leaveTypeName, color: day.leaveTypeColor },
          portion: day.portion,
          status: day.status,
          requestId: day.requestId,
          canOpen: openable.has(day.requestId),
        },
      ];
    });
    const holidays = (await this.holidays.observedBetween(companyId, query.from, query.to))
      .map((entry) => ({ date: entry.date, name: entry.name }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    return { from: query.from, to: query.to, scope, holidays, days: calendarDays(entries) };
  }

  /** The active days of pending (unless left out) and approved requests in the range. */
  private async activeDays(
    companyId: string,
    employeeIds: readonly string[] | 'all',
    query: LeaveCalendarQuery,
  ) {
    const rows = await this.db
      .requireTransaction()
      .select({
        employeeId: leaveRequestDays.employeeId,
        date: leaveRequestDays.date,
        portion: leaveRequestDays.portion,
        requestId: leaveRequests.id,
        approvalInstanceId: leaveRequests.approvalInstanceId,
        status: leaveRequests.status,
        leaveTypeId: leaveTypes.id,
        leaveTypeName: leaveTypes.name,
        leaveTypeColor: leaveTypes.color,
      })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .innerJoin(
        leaveTypes,
        and(
          eq(leaveTypes.companyId, leaveRequests.companyId),
          eq(leaveTypes.id, leaveRequests.leaveTypeId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.active, true),
          gte(leaveRequestDays.date, query.from),
          lte(leaveRequestDays.date, query.to),
          inArray(
            leaveRequests.status,
            query.includePending ? ['pending', 'approved'] : ['approved'],
          ),
          employeeIds === 'all'
            ? undefined
            : inArray(leaveRequestDays.employeeId, [...employeeIds]),
          query.leaveTypeId === undefined
            ? undefined
            : eq(leaveRequests.leaveTypeId, query.leaveTypeId),
        ),
      );
    return rows.flatMap((row) =>
      row.status === 'pending' || row.status === 'approved' ? [{ ...row, status: row.status }] : [],
    );
  }
}

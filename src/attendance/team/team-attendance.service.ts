import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type AttendanceDayRow,
  type AttendanceEventRow,
  attendanceDays,
  attendanceEventsActive,
  type EmployeeRow,
  type Timezone,
} from '../../db/schema';
import { forbidden } from '../../iam/access/permission.guard';
import { isGranted } from '../../iam/access/permission-resolution';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { type DirectoryCardView, DirectoryReader } from '../../people/directory/directory-reader';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { type DayLeave, LeaveDays, leaveByDay, leaveKey, viewLeave } from '../leave/leave-days';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { localDateOf } from '../time/local-time';
import {
  defaultScope,
  inTile,
  type TeamCounts,
  type TeamFilter,
  type TeamScope,
  teamCounts,
} from './team-rules';

export interface TeamQuery {
  readonly date?: string | undefined;
  readonly scope?: TeamScope | undefined;
  readonly departmentId?: string | undefined;
  readonly status?: TeamFilter | undefined;
  readonly q?: string | undefined;
}

export interface Member {
  readonly employee: EmployeeRow;
  readonly card: DirectoryCardView;
}

export interface LocationRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

export interface TeamPersonView {
  readonly card: DirectoryCardView;
  readonly day: AttendanceDayRow | null;
  /** ATT-13: the approved leave of the day. */
  readonly leave: DayLeave | null;
  /** The day's latest clock event, for the place label. */
  readonly latest: AttendanceEventRow | null;
  readonly nearestLocation: LocationRef | null;
}

export interface TeamView {
  readonly date: string;
  /** The company's default timezone: the one that resolves the default date. */
  readonly timezone: Timezone;
  readonly scope: TeamScope;
  readonly counts: TeamCounts;
  readonly people: TeamPersonView[];
}

export interface TeamMapView {
  readonly date: string;
  /** The company's default timezone: the one that resolves the default date. */
  readonly timezone: Timezone;
  readonly scope: TeamScope;
  /** The latest event of each person, with coordinates. */
  readonly markers: {
    card: DirectoryCardView;
    event: AttendanceEventRow;
    nearestLocation: LocationRef | null;
  }[];
  /** The latest event of people whose event has no coordinates (none sent, or anonymized). */
  readonly withoutLocation: { card: DirectoryCardView; event: AttendanceEventRow }[];
  readonly locations: {
    id: string;
    code: string;
    name: string;
    latitude: number;
    longitude: number;
    radiusM: number;
  }[];
}

/**
 * The team view (ATT-09): the people in the viewer's scope with their day, resolved per request.
 * A manager sees their reports (direct, or every level down to ten, as PPL-03's team); holders of
 * `attendance.record.read` see the whole company. Statuses come from `attendance_days` (ATT-07),
 * leave from the `LeaveDays` port (ATT-13). Every read runs in the company's tenant context.
 */
@Injectable()
export class TeamAttendanceService {
  constructor(
    private readonly db: DbContext,
    private readonly directory: DirectoryReader,
    private readonly employees: EmployeeReader,
    private readonly timezone: AttendanceTimezone,
    private readonly locations: WorkLocationsService,
    private readonly leaveDays: LeaveDays,
  ) {}

  /** Whether the viewer holds `attendance.record.read` in the active company. */
  canReadCompany(): boolean {
    const permissions = currentRequestContext()?.tenant?.permissions;
    return permissions !== undefined && isGranted(permissions, 'attendance.record.read', true);
  }

  async team(companyId: string, query: TeamQuery): Promise<TeamView> {
    const timezone = await this.timezone.ofCompany(companyId);
    const date = query.date ?? localDateOf(timezone, new Date());
    const { scope, members } = await this.members(companyId, query, date);
    const ids = members.map((member) => member.employee.id);
    const days = new Map(
      (await this.daysOn(companyId, ids, date)).map((row) => [row.employeeId, row]),
    );
    const latest = await this.latestEvents(companyId, ids, date);
    const entries = await this.db.withTenant(companyId, () =>
      this.leaveDays.approvedDays({ companyId, employeeIds: ids, from: date, to: date }),
    );
    const approved = leaveByDay(entries);
    const refs = await this.locationRefs(companyId);
    const people = members.map((member) => {
      const event = latest.get(member.employee.id) ?? null;
      const day = days.get(member.employee.id);
      return {
        card: member.card,
        day: day ?? null,
        leave: viewLeave(day, approved.get(leaveKey(member.employee.id, date)) ?? null, entries),
        latest: event,
        nearestLocation:
          event?.nearestLocationId == null ? null : (refs.get(event.nearestLocationId) ?? null),
      };
    });
    const asTeamDay = (person: TeamPersonView) => ({
      status: person.day?.status ?? null,
      lateMinutes: person.day?.lateMinutes ?? 0,
      fullDayLeave: person.leave?.portion === 'full',
    });
    const { status } = query;
    return {
      date,
      timezone,
      scope,
      counts: teamCounts(people.map(asTeamDay)),
      people:
        status === undefined
          ? people
          : people.filter((person) => inTile(asTeamDay(person), status)),
    };
  }

  /** The latest clock event of each person in scope on a date, plus the work locations. */
  async map(companyId: string, query: TeamQuery): Promise<TeamMapView> {
    const timezone = await this.timezone.ofCompany(companyId);
    const date = query.date ?? localDateOf(timezone, new Date());
    const { scope, members } = await this.members(companyId, query, date);
    const latest = await this.latestEvents(
      companyId,
      members.map((member) => member.employee.id),
      date,
    );
    const refs = await this.locationRefs(companyId);
    const markers: TeamMapView['markers'] = [];
    const withoutLocation: TeamMapView['withoutLocation'] = [];
    for (const member of members) {
      const event = latest.get(member.employee.id);
      if (event === undefined) {
        continue;
      }
      if (event.latitude === null || event.longitude === null) {
        withoutLocation.push({ card: member.card, event });
      } else {
        markers.push({
          card: member.card,
          event,
          nearestLocation:
            event.nearestLocationId === null ? null : (refs.get(event.nearestLocationId) ?? null),
        });
      }
    }
    const locations = (await this.locations.allActive(companyId)).map((location) => ({
      id: location.id,
      code: location.code,
      name: location.name,
      latitude: location.latitude,
      longitude: location.longitude,
      radiusM: location.radiusM,
    }));
    return { date, timezone, scope, markers, withoutLocation, locations };
  }

  /**
   * An employee the viewer may look at (ATT-09), or `404`: anyone of the company with
   * `attendance.record.read`, else the viewer's own record or one of their reports (ten levels).
   */
  async requireMember(companyId: string, employeeId: string): Promise<EmployeeRow> {
    const [employee] = await this.employees.rowsByIds(companyId, [employeeId]);
    if (employee !== undefined) {
      if (this.canReadCompany()) {
        return employee;
      }
      const viewerId = await this.viewerEmployeeId(companyId);
      if (viewerId !== undefined) {
        if (viewerId === employeeId) {
          return employee;
        }
        const team = await this.directory.team(companyId, viewerId, 'all');
        if (team.some((member) => member.employee.id === employeeId)) {
          return employee;
        }
      }
    }
    throw notFoundProblem('No such employee in your scope.');
  }

  /** The viewer's own active employee ID here, if any. */
  async viewerEmployeeId(companyId: string): Promise<string | undefined> {
    const userId = currentUserId();
    return userId === null ? undefined : this.directory.activeEmployeeIdOf(companyId, userId);
  }

  private async members(
    companyId: string,
    query: TeamQuery,
    date: string,
  ): Promise<{ scope: TeamScope; members: Member[] }> {
    const canReadCompany = this.canReadCompany();
    const viewerId = await this.viewerEmployeeId(companyId);
    const scope =
      query.scope ??
      defaultScope(
        viewerId !== undefined &&
          (await this.directory.team(companyId, viewerId, 'direct')).length > 0,
        canReadCompany,
      );
    let members: Member[];
    if (scope === 'company') {
      if (!canReadCompany) {
        throw forbidden();
      }
      const employed = await this.employees.employmentsOverlapping(companyId, date, date);
      const cards = await this.directory.cardsFor(
        companyId,
        employed.map((employee) => employee.id),
      );
      members = employed.flatMap((employee) => {
        const card = cards.get(employee.id);
        return card === undefined ? [] : [{ employee, card }];
      });
    } else if (viewerId === undefined) {
      members = [];
    } else {
      members = (await this.directory.team(companyId, viewerId, scope)).map(
        ({ card, employee }) => ({
          card,
          employee,
        }),
      );
    }
    const needle = query.q?.trim().toLowerCase();
    return {
      scope,
      members: members
        .filter(
          ({ employee }) =>
            employee.joinDate <= date && (employee.endDate === null || employee.endDate >= date),
        )
        .filter(
          ({ employee }) =>
            query.departmentId === undefined || employee.departmentId === query.departmentId,
        )
        .filter(
          ({ employee, card }) =>
            needle === undefined ||
            needle === '' ||
            card.fullName.toLowerCase().includes(needle) ||
            employee.employeeNo.toLowerCase().includes(needle),
        )
        .sort(
          (a, b) =>
            a.card.fullName.localeCompare(b.card.fullName) ||
            a.employee.id.localeCompare(b.employee.id),
        ),
    };
  }

  private async daysOn(
    companyId: string,
    ids: readonly string[],
    date: string,
  ): Promise<AttendanceDayRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(attendanceDays)
        .where(
          and(
            eq(attendanceDays.companyId, companyId),
            inArray(attendanceDays.employeeId, [...ids]),
            eq(attendanceDays.localDate, date),
          ),
        ),
    );
  }

  private async latestEvents(
    companyId: string,
    ids: readonly string[],
    date: string,
  ): Promise<Map<string, AttendanceEventRow>> {
    if (ids.length === 0) {
      return new Map();
    }
    // ATT-12: active events only; correction events have no location (left out of the map).
    const rows = await this.db.withTenant(companyId, (tx) =>
      tx
        .selectDistinctOn([attendanceEventsActive.employeeId])
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            inArray(attendanceEventsActive.employeeId, [...ids]),
            eq(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(
          asc(attendanceEventsActive.employeeId),
          desc(attendanceEventsActive.occurredAt),
          desc(attendanceEventsActive.id),
        ),
    );
    return new Map(rows.map((row) => [row.employeeId, row]));
  }

  private async locationRefs(companyId: string): Promise<Map<string, LocationRef>> {
    return new Map(
      (await this.locations.codes(companyId)).map((ref) => [
        ref.id,
        { id: ref.id, code: ref.code, name: ref.name },
      ]),
    );
  }
}

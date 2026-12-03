import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { notFoundProblem } from '../../common/problem/problems';
import type { DirectoryCardView } from '../../people/directory/directory-reader';
import { toAttendanceEvent } from '../clock/clock-response';
import { AttendanceCorrectionViews } from '../corrections/correction-views';
import { AttendanceDayReader } from '../days/attendance-day-reader';
import {
  AttendanceDayDetailDto,
  AttendanceMonthDto,
  MonthQueryDto,
  toAttendanceDay,
  toAttendanceMonth,
} from '../days/day-view.schemas';
import { toAttendanceDayLeave } from '../leave/leave-day.schemas';
import { LocationViewAudit } from './location-view-audit';
import {
  MemberDayParamDto,
  MemberParamDto,
  TeamAttendanceDto,
  TeamMapDto,
  TeamMapQueryDto,
  TeamQueryDto,
} from './team.schemas';
import { TeamAttendanceService, type TeamPersonView } from './team-attendance.service';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const OUT_OF_SCOPE = 'NOT_FOUND: no such employee in your scope (your reports, or the company).';

/**
 * Team attendance (ATT-09). The data scope is checked by the service: a manager's reports (resolved
 * per request), or the company with `attendance.record.read`.
 */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance', version: '1' })
export class TeamAttendanceController {
  constructor(
    private readonly team: TeamAttendanceService,
    private readonly reader: AttendanceDayReader,
    private readonly locationAudit: LocationViewAudit,
    private readonly corrections: AttendanceCorrectionViews,
  ) {}

  @Get('team')
  @ApiOperation({
    summary: "The team's attendance of a day",
    description:
      'The counts and the people in scope with their status, first in, last out, place, flags ' +
      'and approved leave. Days without a computed row have no status and are left out of the ' +
      'counts, except a full day of leave, which counts as onLeave.',
  })
  @ZodResponse({ status: 200, type: TeamAttendanceDto, description: 'The day.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, or FORBIDDEN (scope=company needs attendance.record.read).`,
    422: 'VALIDATION_FAILED.',
  })
  async getTeamAttendance(@Query() query: TeamQueryDto) {
    const view = await this.team.team(activeCompanyId(), query);
    return {
      date: view.date,
      timezone: view.timezone,
      scope: view.scope,
      counts: view.counts,
      people: view.people.map(toTeamPerson),
    };
  }

  @Get('team/map')
  @ApiOperation({
    summary: "The team's clock-in map of a day",
    description:
      "Each person's latest event of the date: markers with coordinates, the rest listed " +
      "apart, and the work locations. Showing others' coordinates is audited " +
      '(attendance_location · view, once per viewer, person and date a day).',
  })
  @ZodResponse({ status: 200, type: TeamMapDto, description: 'The map.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, or FORBIDDEN (scope=company needs attendance.record.read).`,
    422: 'VALIDATION_FAILED.',
  })
  async getTeamAttendanceMap(@Query() query: TeamMapQueryDto) {
    const companyId = activeCompanyId();
    const view = await this.team.map(companyId, query);
    const viewerId = await this.team.viewerEmployeeId(companyId);
    await this.locationAudit.record(
      companyId,
      view.markers
        .map((marker) => marker.card.employeeId)
        .filter((employeeId) => employeeId !== viewerId),
      view.date,
      'map',
    );
    return {
      date: view.date,
      timezone: view.timezone,
      scope: view.scope,
      markers: view.markers.map(({ card, event, nearestLocation }) => ({
        employee: toCard(card),
        event: {
          id: event.id,
          kind: event.kind,
          occurredAt: event.occurredAt.toISOString(),
          latitude: event.latitude ?? 0,
          longitude: event.longitude ?? 0,
          accuracyM: event.accuracyM,
          withinLocation: event.withinLocation,
          distanceM: event.distanceM,
          nearestLocation,
          flags: event.flags,
        },
      })),
      withoutLocation: view.withoutLocation.map(({ card, event }) => ({
        employee: toCard(card),
        event: {
          id: event.id,
          kind: event.kind,
          occurredAt: event.occurredAt.toISOString(),
          flags: event.flags,
        },
      })),
      locations: view.locations,
    };
  }

  @Get('employees/:id/days')
  @ApiOperation({
    summary: "A team member's attendance of a month",
    description: 'The ATT-08 month view for a person in scope.',
  })
  @ZodResponse({ status: 200, type: AttendanceMonthDto, description: 'The month.' })
  @ApiProblems({ 403: TENANT_PROBLEMS, 404: OUT_OF_SCOPE, 422: 'VALIDATION_FAILED.' })
  async getEmployeeAttendanceMonth(@Param() params: MemberParamDto, @Query() query: MonthQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.team.requireMember(companyId, params.id);
    const month = query.month ?? (await this.reader.currentMonth(companyId, employee));
    return toAttendanceMonth(await this.reader.month(companyId, employee, month));
  }

  @Get('employees/:id/days/:date')
  @ApiOperation({
    summary: "A team member's attendance of a day",
    description:
      "The day with its events and coordinates (until anonymized). Showing another person's " +
      'coordinates is audited (attendance_location · view).',
  })
  @ZodResponse({ status: 200, type: AttendanceDayDetailDto, description: 'The day.' })
  @ApiProblems({
    403: TENANT_PROBLEMS,
    404: `${OUT_OF_SCOPE} Or the date is outside the employment.`,
    422: 'VALIDATION_FAILED.',
  })
  async getEmployeeAttendanceDay(@Param() params: MemberDayParamDto) {
    const companyId = activeCompanyId();
    const employee = await this.team.requireMember(companyId, params.id);
    const detail = await this.reader.day(companyId, employee, params.date);
    if (detail === undefined) {
      throw notFoundProblem('The date is outside the employment.');
    }
    const viewerId = await this.team.viewerEmployeeId(companyId);
    if (employee.id !== viewerId && detail.events.some((event) => event.row.latitude !== null)) {
      await this.locationAudit.record(companyId, [employee.id], params.date, 'day');
    }
    return {
      day: toAttendanceDay(detail.day),
      events: detail.events.map(toAttendanceEvent),
      ...(await this.corrections.dayState(companyId, employee, params.date)),
    };
  }
}

function toCard(card: DirectoryCardView) {
  return {
    employeeId: card.employeeId,
    fullName: card.fullName,
    avatarUrl: card.avatarUrl,
    primaryPosition: card.primaryPosition,
    department: card.department,
  };
}

function toTeamPerson(person: TeamPersonView) {
  const event = person.latest;
  return {
    employee: toCard(person.card),
    status: person.day?.status ?? null,
    expected: person.day?.expected ?? null,
    firstInAt: person.day?.firstInAt?.toISOString() ?? null,
    lastOutAt: person.day?.lastOutAt?.toISOString() ?? null,
    lateMinutes: person.day?.lateMinutes ?? 0,
    earlyOutMinutes: person.day?.earlyOutMinutes ?? 0,
    place:
      event === null
        ? null
        : {
            kind: event.kind,
            occurredAt: event.occurredAt.toISOString(),
            source: event.source,
            nearestLocation: person.nearestLocation,
            withinLocation: event.withinLocation,
            distanceM: event.distanceM,
            address: event.address,
          },
    flags: person.day?.flags ?? [],
    leave: toAttendanceDayLeave(person.leave),
  };
}

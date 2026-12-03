import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { localDateOf } from '../time/local-time';
import { EmployeeSchedulesService } from './employee-schedules.service';
import {
  AssignScheduleDto,
  AssignScheduleResultDto,
  CreateWorkScheduleDto,
  EmployeeScheduleDto,
  EmployeeScheduleHistoryDto,
  EmployeeScheduleIdParamDto,
  EmployeeScheduleListDto,
  EndEmployeeScheduleDto,
  ListAssignmentsQueryDto,
  ListWorkSchedulesQueryDto,
  ScheduleEmployeeIdParamDto,
  ScheduleInForceDto,
  ScheduleInForceQueryDto,
  UpdateWorkScheduleDto,
  WorkScheduleDto,
  WorkScheduleIdParamDto,
  WorkScheduleListDto,
} from './schedule.schemas';
import { ScheduleResolver } from './schedule-resolver';
import { toEmployeeSchedule, toWorkSchedule } from './schedule-response';
import { WorkSchedulesService } from './work-schedules.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const NOT_FOUND = 'NOT_FOUND: no such work schedule in this company.';
const READ = `${TENANT_PROBLEMS} (needs attendance.schedule.read).`;
const MANAGE = `${TENANT_PROBLEMS} (needs attendance.schedule.manage).`;
const DAYS_PROBLEMS =
  'SCHEDULE_TIME_INVALID (one error per invalid day, days.<weekday>), SCHEDULE_NO_WORKING_DAY, ' +
  'SCHEDULE_CODE_TAKEN (field code), or VALIDATION_FAILED.';

/** The active company's work schedules and their assignments (ATT-02). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'work-schedules', version: '1' })
export class WorkSchedulesController {
  constructor(
    private readonly schedules: WorkSchedulesService,
    private readonly assignments: EmployeeSchedulesService,
  ) {}

  @Get()
  @RequirePermission('attendance.schedule.read')
  @ApiOperation({
    summary: 'List work schedules',
    description: 'The default first, then by name, with the assigned-employee count.',
  })
  @ZodResponse({ status: 200, type: WorkScheduleListDto, description: 'The schedules.' })
  @ApiProblems({ 403: READ })
  async listWorkSchedules(@Query() query: ListWorkSchedulesQueryDto) {
    const views = await this.schedules.list(activeCompanyId(), query.includeArchived ?? false);
    return { data: views.map(toWorkSchedule) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({ summary: 'Create a work schedule' })
  @ZodResponse({ status: 201, type: WorkScheduleDto, description: 'Created.' })
  @ApiProblems({ 403: MANAGE, 422: DAYS_PROBLEMS })
  async createWorkSchedule(@Body() body: CreateWorkScheduleDto) {
    return toWorkSchedule(await this.schedules.create(activeCompanyId(), body));
  }

  @Get(':id')
  @RequirePermission('attendance.schedule.read')
  @ApiOperation({ summary: 'Get a work schedule' })
  @ZodResponse({ status: 200, type: WorkScheduleDto, description: 'The schedule.' })
  @ApiProblems({ 403: READ, 404: NOT_FOUND })
  async getWorkSchedule(@Param() params: WorkScheduleIdParamDto) {
    return toWorkSchedule(await this.schedules.get(activeCompanyId(), params.id));
  }

  @Patch(':id')
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({
    summary: 'Update a work schedule',
    description:
      "Applies from today on. Changing the default schedule's working days also changes the " +
      'company work week, in the same transaction.',
  })
  @ZodResponse({ status: 200, type: WorkScheduleDto, description: 'The updated schedule.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND, 422: DAYS_PROBLEMS })
  async updateWorkSchedule(
    @Param() params: WorkScheduleIdParamDto,
    @Body() body: UpdateWorkScheduleDto,
  ) {
    return toWorkSchedule(await this.schedules.update(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({ summary: 'Archive a work schedule' })
  @ZodResponse({ status: 200, type: WorkScheduleDto, description: 'Archived.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'SCHEDULE_ALREADY_ARCHIVED.',
    422:
      'SCHEDULE_IS_DEFAULT, or SCHEDULE_IN_USE (a current or upcoming assignment; ' +
      'assignedEmployeeCount).',
  })
  async archiveWorkSchedule(@Param() params: WorkScheduleIdParamDto) {
    return toWorkSchedule(await this.schedules.archive(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({ summary: 'Restore an archived work schedule' })
  @ZodResponse({ status: 200, type: WorkScheduleDto, description: 'Active again.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND, 409: 'SCHEDULE_NOT_ARCHIVED.' })
  async restoreWorkSchedule(@Param() params: WorkScheduleIdParamDto) {
    return toWorkSchedule(await this.schedules.restore(activeCompanyId(), params.id));
  }

  @Post(':id/make-default')
  @HttpCode(200)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({
    summary: 'Make a work schedule the company default ("Jadikan default")',
    description:
      'The old default stops being one, and the company work week becomes the working days ' +
      'of the new default.',
  })
  @ZodResponse({ status: 200, type: WorkScheduleDto, description: 'The new default.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND, 422: 'SCHEDULE_ARCHIVED.' })
  async makeDefaultWorkSchedule(@Param() params: WorkScheduleIdParamDto) {
    return toWorkSchedule(await this.schedules.makeDefault(activeCompanyId(), params.id));
  }

  @Get(':id/assignments')
  @RequirePermission('attendance.schedule.read')
  @ApiOperation({
    summary: "List a schedule's assignments",
    description: 'By employee name. Today is the company date.',
  })
  @ZodResponse({ status: 200, type: EmployeeScheduleListDto, description: 'One page.' })
  @ApiProblems({ 403: READ, 404: NOT_FOUND })
  async listScheduleAssignments(
    @Param() params: WorkScheduleIdParamDto,
    @Query() query: ListAssignmentsQueryDto,
  ) {
    const page = await this.assignments.listForSchedule(activeCompanyId(), params.id, query);
    return { data: page.data.map(toEmployeeSchedule), nextCursor: page.nextCursor };
  }

  @Post(':id/assignments')
  @HttpCode(200)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({
    summary: 'Assign the schedule to employees from a date ("Tetapkan ke pegawai")',
    description:
      "Each employee's assignment covering the date ends the day before; later ones are " +
      'cancelled; the new one is open-ended. Failed employees (EMPLOYEE_NOT_FOUND, ' +
      'SCHEDULE_BEFORE_JOIN, EMPLOYMENT_ENDED) are skipped and listed.',
  })
  @ZodResponse({ status: 200, type: AssignScheduleResultDto, description: 'The outcome.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND, 422: 'SCHEDULE_ARCHIVED, or VALIDATION_FAILED.' })
  async assignWorkSchedule(
    @Param() params: WorkScheduleIdParamDto,
    @Body() body: AssignScheduleDto,
  ) {
    return this.assignments.assign(
      activeCompanyId(),
      params.id,
      body.employeeIds,
      body.effectiveFrom,
    );
  }
}

/** Ending one assignment (ATT-02). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'employee-schedules', version: '1' })
export class EmployeeSchedulesController {
  constructor(private readonly assignments: EmployeeSchedulesService) {}

  @Post(':id/end')
  @HttpCode(200)
  @RequirePermission('attendance.schedule.manage')
  @ApiOperation({
    summary: 'End a schedule assignment',
    description: 'The employee falls back to the default schedule from the next day.',
  })
  @ZodResponse({ status: 200, type: EmployeeScheduleDto, description: 'The assignment.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such assignment in this company.',
    422: 'SCHEDULE_END_INVALID (field effectiveTo: before the start, or overlapping the next).',
  })
  async endEmployeeSchedule(
    @Param() params: EmployeeScheduleIdParamDto,
    @Body() body: EndEmployeeScheduleDto,
  ) {
    return toEmployeeSchedule(
      await this.assignments.end(activeCompanyId(), params.id, body.effectiveTo),
    );
  }
}

/** An employee's schedule in force and assignment history (ATT-02). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'employees', version: '1' })
export class EmployeeScheduleViewsController {
  constructor(
    private readonly assignments: EmployeeSchedulesService,
    private readonly schedules: WorkSchedulesService,
    private readonly resolver: ScheduleResolver,
    private readonly timezone: AttendanceTimezone,
  ) {}

  @Get(':id/schedule')
  @RequirePermission('attendance.schedule.read')
  @ApiOperation({
    summary: "The employee's schedule in force on a date",
    description: 'From an assignment, else the company default.',
  })
  @ZodResponse({ status: 200, type: ScheduleInForceDto, description: 'The schedule.' })
  @ApiProblems({ 403: READ, 404: 'NOT_FOUND: no such employee in this company.' })
  async getEmployeeSchedule(
    @Param() params: ScheduleEmployeeIdParamDto,
    @Query() query: ScheduleInForceQueryDto,
  ) {
    const companyId = activeCompanyId();
    const employee = await this.assignments.requireEmployee(companyId, params.id);
    const date = query.date ?? localDateOf(await this.timezone.of(companyId, employee), new Date());
    const resolved = await this.resolver.scheduleFor(companyId, employee.id, date);
    if (resolved === null) {
      return { date, source: 'default' as const, schedule: null, assignment: null };
    }
    const [view] = await this.schedules.viewsOf(companyId, [resolved.schedule]);
    return {
      date,
      source: resolved.source,
      schedule: view === undefined ? null : toWorkSchedule(view),
      assignment:
        resolved.assignment === null
          ? null
          : {
              id: resolved.assignment.id,
              effectiveFrom: resolved.assignment.effectiveFrom,
              effectiveTo: resolved.assignment.effectiveTo,
            },
    };
  }

  @Get(':id/schedules')
  @RequirePermission('attendance.schedule.read')
  @ApiOperation({ summary: "The employee's schedule assignments, newest first" })
  @ZodResponse({ status: 200, type: EmployeeScheduleHistoryDto, description: 'The history.' })
  @ApiProblems({ 403: READ, 404: 'NOT_FOUND: no such employee in this company.' })
  async listEmployeeSchedules(@Param() params: ScheduleEmployeeIdParamDto) {
    const views = await this.assignments.history(activeCompanyId(), params.id);
    return { data: views.map(toEmployeeSchedule) };
  }
}

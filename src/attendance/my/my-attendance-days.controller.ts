import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import type { EmployeeRow } from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { toAttendanceEvent } from '../clock/clock-response';
import { AttendanceCorrectionViews } from '../corrections/correction-views';
import { AttendanceDayReader } from '../days/attendance-day-reader';
import {
  AttendanceDayDetailDto,
  AttendanceMonthDto,
  DayParamDto,
  MonthQueryDto,
  toAttendanceDay,
  toAttendanceMonth,
} from '../days/day-view.schemas';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const NOT_AN_EMPLOYEE = 'NOT_AN_EMPLOYEE: no employment in this company (show the empty state)';

/** "My attendance" (ATT-08): the signed-in employee's own days. Session only, self only. */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'me/attendance/days', version: '1' })
export class MyAttendanceDaysController {
  constructor(
    private readonly employees: EmployeeReader,
    private readonly reader: AttendanceDayReader,
    private readonly corrections: AttendanceCorrectionViews,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'My attendance of a month',
    description:
      'The summary (up to today) and the days of the month. Future days and days not computed ' +
      'yet have no status: only the plan (expected, holiday, day off).',
  })
  @ZodResponse({ status: 200, type: AttendanceMonthDto, description: 'The month.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS}, or ${NOT_AN_EMPLOYEE}.`, 422: 'VALIDATION_FAILED.' })
  async getMyAttendanceMonth(@Query() query: MonthQueryDto) {
    const companyId = activeCompanyId();
    const employee = await this.own(companyId);
    const month = query.month ?? (await this.reader.currentMonth(companyId, employee));
    return toAttendanceMonth(await this.reader.month(companyId, employee, month));
  }

  @Get(':date')
  @ApiOperation({
    summary: 'One day of my attendance',
    description:
      'The day and its clock events (voided ones marked), with my own coordinates, the ' +
      "day's correction and whether I may ask for one (ATT-12).",
  })
  @ZodResponse({ status: 200, type: AttendanceDayDetailDto, description: 'The day.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, or ${NOT_AN_EMPLOYEE}.`,
    404: 'NOT_FOUND: the date is outside my employment.',
    422: 'VALIDATION_FAILED.',
  })
  async getMyAttendanceDay(@Param() params: DayParamDto) {
    const companyId = activeCompanyId();
    const employee = await this.own(companyId);
    const detail = await this.reader.day(companyId, employee, params.date);
    if (detail === undefined) {
      throw notFoundProblem('The date is outside your employment.');
    }
    return {
      day: toAttendanceDay(detail.day),
      events: detail.events.map(toAttendanceEvent),
      ...(await this.corrections.dayState(companyId, employee, params.date)),
    };
  }

  /** The caller's employee record here (the active one, else the latest ended one). */
  private async own(companyId: string): Promise<EmployeeRow> {
    const id = await this.employees.ownId(companyId);
    const [employee] = id === undefined ? [] : await this.employees.rowsByIds(companyId, [id]);
    if (employee === undefined) {
      throw new ProblemException({
        status: 403,
        code: 'NOT_AN_EMPLOYEE',
        detail: 'You have no employment in this company.',
      });
    }
    return employee;
  }
}

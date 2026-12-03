import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { AttendanceDayReader } from '../days/attendance-day-reader';
import { toAttendanceDay } from '../days/day-view.schemas';
import { MemberDayParamDto } from '../team/team.schemas';
import { toAttendanceEvent } from './clock-response';
import { HrClockOutDto, HrClockOutResultDto } from './hr-clock-out.schemas';
import { HrClockOutService } from './hr-clock-out.service';

/** ATT-11: HR records a missing clock-out on an incomplete day ("Catat absen pulang"). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance/employees', version: '1' })
export class HrClockOutController {
  constructor(
    private readonly hrClockOut: HrClockOutService,
    private readonly reader: AttendanceDayReader,
  ) {}

  @Post(':id/days/:date/clock-out')
  @HttpCode(201)
  @RequirePermission('attendance.event.manage')
  @ApiOperation({
    summary: 'Record a missing clock-out',
    description:
      'Adds an `out` event with `source: hr`, the `manual` flag, the reason as its note and no ' +
      'location to an incomplete day, then recomputes the day. Audited as attendance_event · ' +
      'create with the source and the reason.',
  })
  @ZodResponse({ status: 201, type: HrClockOutResultDto, description: 'Recorded.' })
  @ApiProblems({
    403:
      'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN ' +
      '(needs attendance.event.manage).',
    404: 'NOT_FOUND: no such employee in this company.',
    409: 'DAY_NOT_INCOMPLETE (the day is not incomplete), DAILY_EVENT_LIMIT.',
    422:
      'CLOCK_OUT_TIME_INVALID (field time: not after the clock-in, beyond maxShiftHours, after ' +
      'the next event or in the future), or VALIDATION_FAILED.',
  })
  async recordHrClockOut(@Param() params: MemberDayParamDto, @Body() body: HrClockOutDto) {
    const companyId = activeCompanyId();
    const { event, employee } = await this.hrClockOut.record(
      companyId,
      params.id,
      params.date,
      body,
    );
    const detail = await this.reader.day(companyId, employee, params.date);
    if (detail === undefined) {
      throw new Error('The recomputed day is outside the employment');
    }
    return {
      event: toAttendanceEvent({
        row: event,
        nearestLocation: null,
        voidedByCorrectionId: null,
        correctionApprovedBy: null,
      }),
      day: toAttendanceDay(detail.day),
    };
  }
}

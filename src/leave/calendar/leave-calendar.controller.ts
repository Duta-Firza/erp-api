import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { LeaveCalendarDto, LeaveCalendarQueryDto } from './leave-calendar.schemas';
import { LeaveCalendarService } from './leave-calendar.service';

const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';

/**
 * The team leave calendar (LEV-07). The data scope is checked by the service: a manager's reports
 * (resolved per request), or the company with `leave.record.read`.
 */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave', version: '1' })
export class LeaveCalendarController {
  constructor(private readonly calendar: LeaveCalendarService) {}

  @Get('calendar')
  @ApiOperation({
    summary: 'The team leave calendar',
    description:
      'Who is off on each day of the range (at most 42 days): the active days of pending and ' +
      'approved requests of my reports, or of the company with leave.record.read, with the ' +
      'observed holidays.',
  })
  @ZodResponse({ status: 200, type: LeaveCalendarDto, description: 'The calendar.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (scope=company needs leave.record.read).`,
    422: 'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to), VALIDATION_FAILED.',
  })
  async getLeaveCalendar(@Query() query: LeaveCalendarQueryDto) {
    return this.calendar.calendar(activeCompanyId(), {
      ...query,
      includePending: query.includePending ?? true,
    });
  }
}

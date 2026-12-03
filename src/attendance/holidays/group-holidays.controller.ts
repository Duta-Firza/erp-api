import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  CreateGroupHolidaysDto,
  GroupHolidaysQueryDto,
  HolidayBatchDto,
  HolidayDto,
  HolidayIdParamDto,
  HolidayListDto,
  toHoliday,
  UpdateGroupHolidayDto,
} from './holiday.schemas';
import { HolidaysService } from './holidays.service';

const FORBIDDEN = 'FORBIDDEN: needs attendance.national_holiday.manage from a group role.';
const NOT_FOUND = 'NOT_FOUND: no such group holiday.';

/** The group calendar of national holidays and collective leave (ATT-01). */
@ApiTags('group')
@Controller({ path: 'group/holidays', version: '1' })
export class GroupHolidaysController {
  constructor(private readonly holidays: HolidaysService) {}

  @Get()
  @RequirePermission('attendance.national_holiday.manage')
  @ApiOperation({
    summary: 'List the group holidays of a year',
    description: 'Sorted by date. Archived holidays only with includeArchived=true.',
  })
  @ZodResponse({ status: 200, type: HolidayListDto, description: 'The year.' })
  @ApiProblems({ 403: FORBIDDEN })
  async listGroupHolidays(@Query() query: GroupHolidaysQueryDto) {
    const year = query.year ?? (await this.holidays.currentGroupYear());
    const rows = await this.holidays.listGroup(year, query.includeArchived ?? false);
    return { year, data: rows.map(toHoliday) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('attendance.national_holiday.manage')
  @ApiOperation({
    summary: 'Add a group holiday',
    description:
      'One row per date of the range, all or nothing. It appears in every company calendar.',
  })
  @ZodResponse({ status: 201, type: HolidayBatchDto, description: 'The rows created.' })
  @ApiProblems({
    403: FORBIDDEN,
    422:
      'HOLIDAY_DUPLICATE (meta.dates lists the clashing dates), HOLIDAY_RANGE_TOO_LONG or ' +
      'HOLIDAY_RANGE_INVALID (field endDate), or VALIDATION_FAILED.',
  })
  async createGroupHolidays(@Body() body: CreateGroupHolidaysDto) {
    return { data: (await this.holidays.createGroup(body)).map(toHoliday) };
  }

  @Patch(':id')
  @RequirePermission('attendance.national_holiday.manage')
  @ApiOperation({ summary: 'Change a group holiday' })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'The updated holiday.' })
  @ApiProblems({
    403: FORBIDDEN,
    404: NOT_FOUND,
    422: 'HOLIDAY_DUPLICATE, or VALIDATION_FAILED.',
  })
  async updateGroupHoliday(
    @Param() params: HolidayIdParamDto,
    @Body() body: UpdateGroupHolidayDto,
  ) {
    return toHoliday(await this.holidays.updateGroup(params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('attendance.national_holiday.manage')
  @ApiOperation({
    summary: 'Archive a group holiday',
    description: 'It disappears from every calendar and computation.',
  })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'Archived.' })
  @ApiProblems({ 403: FORBIDDEN, 404: NOT_FOUND, 409: 'HOLIDAY_ALREADY_ARCHIVED.' })
  async archiveGroupHoliday(@Param() params: HolidayIdParamDto) {
    return toHoliday(await this.holidays.archiveGroup(params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('attendance.national_holiday.manage')
  @ApiOperation({ summary: 'Restore an archived group holiday' })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'Active again.' })
  @ApiProblems({
    403: FORBIDDEN,
    404: NOT_FOUND,
    409: 'HOLIDAY_NOT_ARCHIVED.',
    422: 'HOLIDAY_DUPLICATE: an active holiday has the same name on that date.',
  })
  async restoreGroupHoliday(@Param() params: HolidayIdParamDto) {
    return toHoliday(await this.holidays.restoreGroup(params.id));
  }
}

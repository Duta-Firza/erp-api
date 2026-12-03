import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  CreateHolidaysDto,
  HolidayBatchDto,
  HolidayCalendarDto,
  HolidayDto,
  HolidayIdParamDto,
  HolidayObservanceDto,
  HolidaysQueryDto,
  toCalendarEntry,
  toHoliday,
  UpdateHolidayDto,
} from './holiday.schemas';
import { HolidayCalendar } from './holiday-calendar';
import { HolidaysService } from './holidays.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';
const NOT_FOUND = 'NOT_FOUND: no such company holiday (group holidays are not editable here).';

/** The active company's holiday calendar (ATT-01). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'holidays', version: '1' })
export class HolidaysController {
  constructor(
    private readonly holidays: HolidaysService,
    private readonly calendar: HolidayCalendar,
  ) {}

  @Get()
  @RequirePermission('attendance.holiday.read')
  @ApiOperation({
    summary: "The company's effective holiday calendar of a year",
    description:
      'Group holidays with their observance and exclusion reason, and company holidays, sorted ' +
      'by date. Archived rows are left out (includeArchived=true adds archived company holidays).',
  })
  @ZodResponse({ status: 200, type: HolidayCalendarDto, description: 'The year.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs attendance.holiday.read).` })
  async listHolidays(@Query() query: HolidaysQueryDto) {
    const companyId = activeCompanyId();
    const year = query.year ?? (await this.holidays.currentCompanyYear(companyId));
    const entries = await this.calendar.yearView(companyId, year, {
      includeArchivedCompanyRows: query.includeArchived ?? false,
    });
    return { year, data: entries.map(toCalendarEntry) };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('attendance.holiday.manage')
  @ApiOperation({
    summary: 'Add a company holiday',
    description: 'One row per date of the range, all or nothing. Only this company sees it.',
  })
  @ZodResponse({ status: 201, type: HolidayBatchDto, description: 'The rows created.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.holiday.manage).`,
    422:
      'HOLIDAY_DUPLICATE (meta.dates lists the clashing dates), HOLIDAY_RANGE_TOO_LONG or ' +
      'HOLIDAY_RANGE_INVALID (field endDate), or VALIDATION_FAILED.',
  })
  async createHolidays(@Body() body: CreateHolidaysDto) {
    return { data: (await this.holidays.createCompany(activeCompanyId(), body)).map(toHoliday) };
  }

  @Patch(':id')
  @RequirePermission('attendance.holiday.manage')
  @ApiOperation({ summary: 'Change a company holiday' })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'The updated holiday.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.holiday.manage).`,
    404: NOT_FOUND,
    422: 'HOLIDAY_DUPLICATE, or VALIDATION_FAILED.',
  })
  async updateHoliday(@Param() params: HolidayIdParamDto, @Body() body: UpdateHolidayDto) {
    return toHoliday(await this.holidays.updateCompany(activeCompanyId(), params.id, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('attendance.holiday.manage')
  @ApiOperation({ summary: 'Archive a company holiday' })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'Archived.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.holiday.manage).`,
    404: NOT_FOUND,
    409: 'HOLIDAY_ALREADY_ARCHIVED.',
  })
  async archiveHoliday(@Param() params: HolidayIdParamDto) {
    return toHoliday(await this.holidays.archiveCompany(activeCompanyId(), params.id));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('attendance.holiday.manage')
  @ApiOperation({ summary: 'Restore an archived company holiday' })
  @ZodResponse({ status: 200, type: HolidayDto, description: 'Active again.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.holiday.manage).`,
    404: NOT_FOUND,
    409: 'HOLIDAY_NOT_ARCHIVED.',
    422: 'HOLIDAY_DUPLICATE: an active holiday has the same name on that date.',
  })
  async restoreHoliday(@Param() params: HolidayIdParamDto) {
    return toHoliday(await this.holidays.restoreCompany(activeCompanyId(), params.id));
  }

  @Put(':id/observance')
  @HttpCode(204)
  @RequirePermission('attendance.holiday.manage')
  @ApiOperation({
    summary: 'Set whether the company observes a group holiday ("Diliburkan")',
    description:
      'observed=false: the company works that day (an exclusion with an optional reason). ' +
      'observed=true removes the exclusion. Group holidays only.',
  })
  @ApiNoContentResponse({ description: 'Saved.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs attendance.holiday.manage).`,
    404: 'NOT_FOUND: no such active group holiday (company holidays are not observable).',
  })
  async setHolidayObservance(
    @Param() params: HolidayIdParamDto,
    @Body() body: HolidayObservanceDto,
  ): Promise<void> {
    await this.holidays.setObservance(
      activeCompanyId(),
      params.id,
      body.observed,
      body.observed ? null : body.reason,
    );
  }
}

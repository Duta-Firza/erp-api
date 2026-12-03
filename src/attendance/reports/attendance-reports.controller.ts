import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { contentDisposition } from '../../platform/storage/file-purposes';
import { toAttendanceDayLeave } from '../leave/leave-day.schemas';
import { LocationViewAudit } from '../team/location-view-audit';
import { TeamAttendanceService } from '../team/team-attendance.service';
import { AttendanceReportExporter } from './attendance-report-exporter';
import {
  AttendanceReportsService,
  type DailyRow,
  type EventRow,
} from './attendance-reports.service';
import {
  DailyReportDto,
  DailyReportQueryDto,
  EventsReportDto,
  EventsReportQueryDto,
  ExportReportQueryDto,
  RecapReportDto,
  RecapReportQueryDto,
  ReportViewParamDto,
} from './report.schemas';
import { EXPORT_CONTENT_TYPES } from './report-export';

const TENANT_PROBLEMS = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const READ = `${TENANT_PROBLEMS}, or FORBIDDEN (needs attendance.report.read).`;
const PERIOD =
  'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to: recap over 3 months, daily ' +
  'and events over 31 days), INVALID_CURSOR or VALIDATION_FAILED.';

/**
 * Attendance reports (ATT-10): the recap, the daily rows and the clock events of the company, and
 * their XLSX or CSV export. Codes stay untranslated in the JSON views; exports are in the
 * downloader's language.
 */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance/reports', version: '1' })
export class AttendanceReportsController {
  constructor(
    private readonly reports: AttendanceReportsService,
    private readonly exporter: AttendanceReportExporter,
    private readonly team: TeamAttendanceService,
    private readonly locationAudit: LocationViewAudit,
  ) {}

  @Get('recap')
  @RequirePermission('attendance.report.read')
  @ApiOperation({
    summary: 'The attendance recap',
    description:
      'One row per employee employed in the period, by name: day counts (expected days up to ' +
      'today), late, early-out and short minutes, worked minutes, flagged events and corrected days.',
  })
  @ZodResponse({ status: 200, type: RecapReportDto, description: 'One page.' })
  @ApiProblems({ 403: READ, 422: PERIOD })
  async listAttendanceRecap(@Query() query: RecapReportQueryDto) {
    const page = await this.reports.recap(activeCompanyId(), query, query);
    return { data: page.data, nextCursor: page.nextCursor };
  }

  @Get('daily')
  @RequirePermission('attendance.report.read')
  @ApiOperation({
    summary: 'The daily attendance report',
    description:
      'One row per employee and computed day (ATT-07), by name and date, with the places of the ' +
      'first clock-in and the last clock-out (no coordinates).',
  })
  @ZodResponse({ status: 200, type: DailyReportDto, description: 'One page.' })
  @ApiProblems({ 403: READ, 422: PERIOD })
  async listAttendanceDailyReport(@Query() query: DailyReportQueryDto) {
    const page = await this.reports.daily(activeCompanyId(), query, query);
    return { data: page.data.map(toDailyRow), nextCursor: page.nextCursor };
  }

  @Get('events')
  @RequirePermission('attendance.report.read')
  @ApiOperation({
    summary: 'The clock events report',
    description:
      'One row per clock event, by name and time, with coordinates until anonymized. Events voided ' +
      'by corrections only with includeVoided (ATT-12). Showing ' +
      "other people's coordinates is audited (attendance_location · view, once per viewer and day).",
  })
  @ZodResponse({ status: 200, type: EventsReportDto, description: 'One page.' })
  @ApiProblems({ 403: READ, 422: PERIOD })
  async listAttendanceEventsReport(@Query() query: EventsReportQueryDto) {
    const companyId = activeCompanyId();
    const page = await this.reports.events(companyId, query, query);
    const viewerId = await this.team.viewerEmployeeId(companyId);
    await this.locationAudit.recordReport(
      companyId,
      page.data
        .filter((row) => row.event.latitude !== null && row.employee.employeeId !== viewerId)
        .map((row) => row.employee.employeeId),
      query,
    );
    return { data: page.data.map(toEventRow), nextCursor: page.nextCursor };
  }

  @Get(':view/export')
  @RequirePermission('attendance.report.export')
  @ApiOperation({
    summary: 'Export a report',
    description:
      'The view with its filters as XLSX or CSV (UTF-8 with a BOM; formula-like text prefixed ' +
      "with an apostrophe), in the caller's language (`users.locale`), named for example " +
      '`absensi-rekap-DF-2026-12.xlsx`. At most 100,000 rows. Audited as attendance_report · ' +
      'export with the view, filters, format and row count.',
  })
  @ApiProduces(EXPORT_CONTENT_TYPES.xlsx, 'text/csv')
  @ApiOkResponse({
    description: 'The file.',
    content: {
      [EXPORT_CONTENT_TYPES.xlsx]: { schema: { type: 'string', format: 'binary' } },
      'text/csv': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiProblems({
    403: `${TENANT_PROBLEMS}, or FORBIDDEN (needs attendance.report.export).`,
    422: `EXPORT_TOO_LARGE (rowCount, maxRows), ${PERIOD}`,
  })
  async exportAttendanceReport(
    @Param() params: ReportViewParamDto,
    @Query() query: ExportReportQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    const file = await this.exporter.export(activeCompanyId(), params.view, query, query.format);
    reply
      .header('content-type', file.contentType)
      .header('content-disposition', contentDisposition('attachment', file.fileName))
      .header('cache-control', 'no-store');
    return file.body;
  }
}

function toDailyRow(row: DailyRow) {
  const { day } = row;
  return {
    employee: row.employee,
    date: day.localDate,
    timezone: day.timezone,
    status: day.status,
    expected: day.expected,
    schedule: day.scheduleSnapshot,
    firstInAt: day.firstInAt?.toISOString() ?? null,
    firstInPlace: row.firstInPlace,
    lastOutAt: day.lastOutAt?.toISOString() ?? null,
    lastOutPlace: row.lastOutPlace,
    presenceMinutes: day.presenceMinutes,
    workedMinutes: day.workedMinutes,
    lateMinutes: day.lateMinutes,
    earlyOutMinutes: day.earlyOutMinutes,
    shortMinutes: day.shortMinutes,
    flags: day.flags,
    leave: toAttendanceDayLeave(row.leave),
  };
}

function toEventRow(row: EventRow) {
  const { event } = row;
  return {
    employee: row.employee,
    id: event.id,
    date: event.localDate,
    timezone: event.timezone,
    kind: event.kind,
    occurredAt: event.occurredAt.toISOString(),
    source: event.source,
    nearestLocation: row.nearestLocation,
    withinLocation: event.withinLocation,
    distanceM: event.distanceM,
    address: event.address,
    accuracyM: event.accuracyM,
    latitude: event.latitude,
    longitude: event.longitude,
    anonymized: event.anonymizedAt !== null,
    flags: event.flags,
    note: event.note,
    device: event.device,
    correctionId: event.correctionId,
    voided: row.voided,
  };
}

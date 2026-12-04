import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { RequestAttachmentUrlDto } from '../../platform/files/file.schemas';
import { AttendanceCorrectionsService } from './attendance-corrections.service';
import {
  ApplyCorrectionDto,
  CorrectionDetailDto,
  CorrectionIdParamDto,
  CorrectionListDto,
  CorrectionPreviewDto,
  CorrectionPreviewInputDto,
  CorrectionsQueryDto,
  EmployeeDayParamDto,
  HrCorrectionPreviewInputDto,
  MyCorrectionsQueryDto,
  SubmitCorrectionDto,
} from './correction.schemas';
import type { CorrectionEvaluation } from './correction-evaluator';
import { AttendanceCorrectionViews } from './correction-views';

const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const RULES =
  'CORRECTION_DATE_OUT_OF_WINDOW (earliestDate), CORRECTION_LIMIT_REACHED (limit), ' +
  'CORRECTION_NO_CHANGES, CORRECTION_EVENT_INVALID (eventId), CORRECTION_SEQUENCE_INVALID ' +
  '(problems; one errors[] entry per problem: alternation, shift_too_long, in_future, ' +
  'overlaps_adjacent_day, daily_limit)';

function requireIdempotencyKey(key: string | undefined): string {
  if (key === undefined || !IDEMPOTENCY_KEY.test(key)) {
    throw new ProblemException({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      detail: 'Send an Idempotency-Key header of 1 to 128 visible ASCII characters.',
    });
  }
  return key;
}

function toPreview(date: string, evaluation: CorrectionEvaluation) {
  return {
    date,
    timezone: evaluation.timezone,
    before: evaluation.before,
    after: evaluation.after,
    errors: evaluation.errors.map((error) => ({ ...error })),
  };
}

/** Attendance correction requests (ATT-12). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance/corrections', version: '1' })
export class AttendanceCorrectionsController {
  constructor(
    private readonly corrections: AttendanceCorrectionsService,
    private readonly views: AttendanceCorrectionViews,
  ) {}

  @Post('preview')
  @HttpCode(200)
  @RequirePermission('attendance.correction.create')
  @ApiOperation({
    summary: 'Preview a correction of my attendance',
    description:
      'The day before and after by the ATT-07 rules ("Tidak lengkap → Hadir · 8 j 0 m"), and ' +
      'every rule the correction breaks.',
  })
  @ZodResponse({ status: 200, type: CorrectionPreviewDto, description: 'The preview.' })
  @ApiProblems({
    403: `${TENANT}, FORBIDDEN, or NOT_AN_EMPLOYEE.`,
    422: 'VALIDATION_FAILED.',
  })
  async previewAttendanceCorrection(@Body() body: CorrectionPreviewInputDto) {
    return toPreview(body.date, await this.corrections.preview(activeCompanyId(), body));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('attendance.correction.create')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Ask for a correction of my attendance',
    description:
      '"Kirim koreksi". Under the employee lock: every rule, the pending correction, then the ' +
      'approval engine. If every approval step is skipped it comes back approved and applied. ' +
      'The same key and payload again answers 200 with the original.',
  })
  @ZodResponse({ status: 201, type: CorrectionDetailDto, description: 'Submitted.' })
  @ApiResponse({ status: 200, type: CorrectionDetailDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: `${TENANT}, FORBIDDEN, or NOT_AN_EMPLOYEE.`,
    409: 'CORRECTION_PENDING_EXISTS (correctionId), IDEMPOTENCY_KEY_REUSED.',
    422: `${RULES}, ATTACHMENT_INVALID, IDEMPOTENCY_KEY_REQUIRED, VALIDATION_FAILED.`,
  })
  async submitAttendanceCorrection(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: SubmitCorrectionDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const companyId = activeCompanyId();
    const { correction, replayed } = await this.corrections.submit(
      companyId,
      requireIdempotencyKey(key),
      body,
    );
    if (replayed) {
      reply.status(200);
    }
    return this.views.detail(companyId, correction);
  }

  @Get()
  @RequirePermission('attendance.record.read')
  @ApiOperation({
    summary: 'Every attendance correction',
    description:
      'Absensi · Koreksi (HR): the corrections of the company, newest first, by status, a period ' +
      'of corrected days (at most 3 months; default the 3 months up to today), department and ' +
      'name or employee number.',
  })
  @ZodResponse({ status: 200, type: CorrectionListDto, description: 'One page.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (needs attendance.record.read).`,
    422: 'DATE_RANGE_INVALID, DATE_RANGE_TOO_LONG, INVALID_CURSOR or VALIDATION_FAILED.',
  })
  async listAttendanceCorrections(@Query() query: CorrectionsQueryDto) {
    return this.views.listAll(activeCompanyId(), query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'An attendance correction',
    description:
      'The employee and date, the changes, the day before and after, the reason, the attachment ' +
      'name, the approval summary and `can`. For the requester, its approvers and ' +
      'attendance.record.read.',
  })
  @ZodResponse({ status: 200, type: CorrectionDetailDto, description: 'The correction.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.' })
  async getAttendanceCorrection(@Param() params: CorrectionIdParamDto) {
    const companyId = activeCompanyId();
    return this.views.detail(companyId, await this.corrections.requireRow(companyId, params.id));
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequirePermission('attendance.correction.create')
  @ApiOperation({
    summary: 'Withdraw my pending correction',
    description: '"Batalkan pengajuan".',
  })
  @ZodResponse({ status: 200, type: CorrectionDetailDto, description: 'Withdrawn.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (not the requester).`,
    404: 'NOT_FOUND.',
    409: 'CORRECTION_NOT_PENDING, APPROVAL_ALREADY_DECIDED.',
  })
  async withdrawAttendanceCorrection(@Param() params: CorrectionIdParamDto) {
    const companyId = activeCompanyId();
    return this.views.detail(companyId, await this.corrections.withdraw(companyId, params.id));
  }

  @Get(':id/attachment')
  @ApiOperation({
    summary: "Download a correction's attachment",
    description: 'A presigned URL valid for 5 minutes, for whoever may read the correction.',
  })
  @ZodResponse({ status: 200, type: RequestAttachmentUrlDto, description: 'The URL.' })
  @ApiProblems({
    403: TENANT,
    404: 'NOT_FOUND (no such correction you may read, or no attachment).',
  })
  async getAttendanceCorrectionAttachment(@Param() params: CorrectionIdParamDto) {
    const companyId = activeCompanyId();
    const correction = await this.corrections.requireRow(companyId, params.id);
    await this.views.requireVisible(companyId, correction);
    return this.corrections.attachmentUrl(companyId, correction);
  }
}

/** My attendance corrections (ATT-12). Session only, self only. */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'me/attendance/corrections', version: '1' })
export class MyAttendanceCorrectionsController {
  constructor(private readonly views: AttendanceCorrectionViews) {}

  @Get()
  @ApiOperation({
    summary: 'My attendance corrections',
    description: 'Newest first, by status and the month of the corrected day.',
  })
  @ZodResponse({ status: 200, type: CorrectionListDto, description: 'One page.' })
  @ApiProblems({
    403: `${TENANT}, or NOT_AN_EMPLOYEE.`,
    422: 'INVALID_CURSOR or VALIDATION_FAILED.',
  })
  async listMyAttendanceCorrections(@Query() query: MyCorrectionsQueryDto) {
    return this.views.listOwn(activeCompanyId(), query);
  }
}

/** HR corrections applied at once, and their preview (ATT-12). */
@ApiTags('attendance')
@TenantScoped()
@Controller({ path: 'attendance/employees', version: '1' })
export class HrAttendanceCorrectionsController {
  constructor(
    private readonly corrections: AttendanceCorrectionsService,
    private readonly views: AttendanceCorrectionViews,
  ) {}

  @Post(':id/days/:date/corrections/preview')
  @HttpCode(200)
  @RequirePermission('attendance.event.manage')
  @ApiOperation({
    summary: "Preview a correction of an employee's attendance",
    description:
      'The day before and after, and every rule the correction breaks, by the rules of the HR ' +
      'correction (`POST /attendance/employees/{id}/days/{date}/corrections`): any date of the ' +
      'employment up to today, no window, no monthly limit, allowed while a correction of the ' +
      'employee is pending. Reads only.',
  })
  @ZodResponse({ status: 200, type: CorrectionPreviewDto, description: 'The preview.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (needs attendance.event.manage).`,
    404: 'NOT_FOUND: no such employee.',
    422: 'VALIDATION_FAILED.',
  })
  async previewEmployeeAttendanceCorrection(
    @Param() params: EmployeeDayParamDto,
    @Body() body: HrCorrectionPreviewInputDto,
  ) {
    return toPreview(
      params.date,
      await this.corrections.previewAsHr(activeCompanyId(), params.id, params.date, body.changes),
    );
  }

  @Post(':id/days/:date/corrections')
  @HttpCode(201)
  @RequirePermission('attendance.event.manage')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: "Correct an employee's attendance",
    description:
      '"Koreksi absensi" with a required "Catatan HR": applied at once (origin `hr`, approved, ' +
      'no approval), the day recomputed, audited, and the employee told ' +
      '(attendance.correction.applied). Any date of the employment up to today; the window and ' +
      'the monthly limit do not apply. The same key and payload again answers 200.',
  })
  @ZodResponse({ status: 201, type: CorrectionDetailDto, description: 'Applied.' })
  @ApiResponse({ status: 200, type: CorrectionDetailDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (needs attendance.event.manage).`,
    404: 'NOT_FOUND: no such employee.',
    409: 'IDEMPOTENCY_KEY_REUSED.',
    422: `${RULES}, IDEMPOTENCY_KEY_REQUIRED, VALIDATION_FAILED.`,
  })
  async applyAttendanceCorrection(
    @Param() params: EmployeeDayParamDto,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: ApplyCorrectionDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const companyId = activeCompanyId();
    const { correction, replayed } = await this.corrections.applyAsHr(
      companyId,
      params.id,
      params.date,
      requireIdempotencyKey(key),
      body,
    );
    if (replayed) {
      reply.status(200);
    }
    // The HR user who applied it may read it, with or without attendance.record.read.
    return this.views.detail(companyId, correction, 'admin');
  }
}

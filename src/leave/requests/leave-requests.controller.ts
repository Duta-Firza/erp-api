import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { RequestAttachmentUrlDto } from '../../platform/files/file.schemas';
import { HrCancelDto, HrLeaveRequestsQueryDto } from '../admin/leave-admin.schemas';
import { LeaveAdminViews } from '../admin/leave-admin-views';
import { LeaveHrService } from '../admin/leave-hr.service';
import { LeaveRequestPageDto } from '../balances/balance.schemas';
import { LeaveLedgerViews } from '../ledger/leave-ledger-views';
import {
  AttachmentInputDto,
  CancellationInputDto,
  LeaveCancellationDto,
  LeavePreviewDto,
  LeavePreviewInputDto,
  LeaveRequestDetailDto,
  LeaveSubmitDto,
  MyLeaveTypesDto,
  RequestIdParamDto,
} from './leave-request.schemas';
import { type Evaluation, LeaveRequestEvaluator } from './leave-request-evaluator';
import { LeaveRequestViews } from './leave-request-views';
import { LeaveRequestsService } from './leave-requests.service';

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const RULES =
  'LEAVE_TYPE_UNAVAILABLE, LEAVE_NOT_ELIGIBLE (eligibleFrom), LEAVE_RANGE_INVALID, LEAVE_RANGE_TOO_LONG, ' +
  'LEAVE_OUTSIDE_EMPLOYMENT (joinDate, endDate), LEAVE_BEFORE_START_DATE (leaveStartDate), ' +
  'LEAVE_HALF_DAY_NOT_ALLOWED, LEAVE_NO_WORKING_DAYS, LEAVE_NOTICE_TOO_SHORT (earliestStartDate), ' +
  'LEAVE_BACKDATE_TOO_FAR (earliestStartDate), LEAVE_MAX_DAYS_EXCEEDED (maxDays), ' +
  'LEAVE_PERIOD_LIMIT_EXCEEDED (limitDays, usedDays, unit), LEAVE_ATTACHMENT_REQUIRED, ' +
  'LEAVE_ATTACHMENT_NOT_ALLOWED, ATTACHMENT_INVALID, HANDOVER_INVALID, LEAVE_BALANCE_INSUFFICIENT ' +
  '(periodStart, available, requested), IDEMPOTENCY_KEY_REQUIRED, VALIDATION_FAILED';

export function requireIdempotencyKey(key: string | undefined): string {
  if (key === undefined || !IDEMPOTENCY_KEY.test(key)) {
    throw new ProblemException({
      status: 422,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      detail: 'Send an Idempotency-Key header of 1 to 128 visible ASCII characters.',
    });
  }
  return key;
}

/** The `LeavePreview` response of an evaluation (LEV-04, and LEV-08's HR preview). */
export function toLeavePreview(result: Evaluation) {
  return {
    ...result,
    days: result.days.map((day) => ({
      date: day.date,
      counted: day.counted,
      amount: day.amount,
      reason: day.reason,
      holidayName: day.holidayName,
      periodStart: day.periodStart,
      attendanceRecorded: day.attendanceRecorded,
    })),
    errors: result.errors.map((error) => ({ code: error.code, ...error.members })),
  };
}

/** My requestable leave types (LEV-04). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'me/leave', version: '1' })
export class MyLeaveTypesController {
  constructor(
    private readonly views: LeaveRequestViews,
    private readonly ledgerViews: LeaveLedgerViews,
    private readonly evaluator: LeaveRequestEvaluator,
  ) {}

  @Get('types')
  @ApiOperation({
    summary: 'My requestable leave types',
    description:
      'Active, self-service types for my employment type, with their rules and eligibility.',
  })
  @ZodResponse({ status: 200, type: MyLeaveTypesDto, description: 'The types.' })
  @ApiProblems({ 403: `${TENANT}, or NOT_AN_EMPLOYEE.` })
  async listMyLeaveTypes() {
    const companyId = activeCompanyId();
    const employee = await this.ledgerViews.ownEmployee(companyId);
    return this.views.myTypes(companyId, employee, await this.evaluator.today(companyId));
  }
}

/** Leave requests (LEV-04, LEV-05). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-requests', version: '1' })
export class LeaveRequestsController {
  constructor(
    private readonly requests: LeaveRequestsService,
    private readonly views: LeaveRequestViews,
    private readonly adminViews: LeaveAdminViews,
    private readonly hr: LeaveHrService,
  ) {}

  @Get()
  @RequirePermission('leave.record.read')
  @ApiOperation({
    summary: 'The leave requests of the company',
    description:
      '"Pengajuan" (LEV-08): every request overlapping the period (at most 12 months), newest ' +
      'first, HR-recorded leave included (`origin: hr`). Rows open `GET /leave-requests/{id}`.',
  })
  @ZodResponse({ status: 200, type: LeaveRequestPageDto, description: 'A page of requests.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (needs leave.record.read).`,
    422:
      'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to: over 12 months), ' +
      'INVALID_CURSOR or VALIDATION_FAILED.',
  })
  async listLeaveRequests(@Query() query: HrLeaveRequestsQueryDto) {
    this.adminViews.checkPeriod(query.from, query.to);
    return this.views.list(activeCompanyId(), query);
  }

  @Post('preview')
  @HttpCode(200)
  @RequirePermission('leave.request.create')
  @ApiOperation({
    summary: 'Preview a leave request',
    description:
      'Every date with why it counts or not, the effect on each leave year, warnings and errors.',
  })
  @ZodResponse({ status: 200, type: LeavePreviewDto, description: 'The preview.' })
  @ApiProblems({
    403: `${TENANT}, NOT_AN_EMPLOYEE or FORBIDDEN.`,
    422: 'LEAVE_TYPE_UNAVAILABLE, VALIDATION_FAILED.',
  })
  async previewLeaveRequest(@Body() body: LeavePreviewInputDto) {
    return toLeavePreview(
      await this.requests.preview(activeCompanyId(), {
        ...body,
        halfDayPart: body.halfDayPart ?? null,
      }),
    );
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('leave.request.create')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Submit a leave request',
    description:
      'Under the employee lock: every rule again, the pending request with its counted days, then the ' +
      'approval engine. If every approval step is skipped, the request comes back approved. The same ' +
      'key and payload again answers 200 with the original.',
  })
  @ZodResponse({ status: 201, type: LeaveRequestDetailDto, description: 'Submitted.' })
  @ApiResponse({ status: 200, type: LeaveRequestDetailDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: `${TENANT}, NOT_AN_EMPLOYEE or FORBIDDEN.`,
    409: 'LEAVE_OVERLAP (conflicts: [{ requestId, date }]), IDEMPOTENCY_KEY_REUSED.',
    422: RULES,
  })
  async submitLeaveRequest(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: LeaveSubmitDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const companyId = activeCompanyId();
    const { request, replayed } = await this.requests.submit(
      companyId,
      requireIdempotencyKey(key),
      {
        ...body,
        halfDayPart: body.halfDayPart ?? null,
      },
    );
    if (replayed) {
      reply.status(200);
    }
    return this.views.detail(companyId, request);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'A leave request',
    description:
      'Its days, effect per leave year, attachment name, handover, approval summary, latest ' +
      'cancellation and `can`. For the requester, its approvers and `leave.record.read`.',
  })
  @ZodResponse({ status: 200, type: LeaveRequestDetailDto, description: 'The request.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND.' })
  async getLeaveRequest(@Param() params: RequestIdParamDto) {
    const companyId = activeCompanyId();
    return this.views.detail(companyId, await this.requests.requireRow(companyId, params.id));
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequirePermission('leave.request.create')
  @ApiOperation({
    summary: 'Withdraw my pending leave request',
    description: '"Batalkan pengajuan".',
  })
  @ZodResponse({ status: 200, type: LeaveRequestDetailDto, description: 'Withdrawn.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (not the requester).`,
    404: 'NOT_FOUND.',
    409: 'LEAVE_REQUEST_NOT_PENDING, APPROVAL_ALREADY_DECIDED.',
  })
  async withdrawLeaveRequest(@Param() params: RequestIdParamDto) {
    const companyId = activeCompanyId();
    return this.views.detail(companyId, await this.requests.withdraw(companyId, params.id));
  }

  @Post(':id/cancellations')
  @HttpCode(201)
  @RequirePermission('leave.request.create')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Ask to cancel my approved leave',
    description: '"Ajukan pembatalan": goes through approval; the leave stays approved meanwhile.',
  })
  @ZodResponse({ status: 201, type: LeaveCancellationDto, description: 'Submitted.' })
  @ApiResponse({ status: 200, type: LeaveCancellationDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (not the requester).`,
    404: 'NOT_FOUND.',
    409: 'LEAVE_REQUEST_NOT_APPROVED, LEAVE_CANCELLATION_PENDING, IDEMPOTENCY_KEY_REUSED.',
    422: 'LEAVE_CANCELLATION_TOO_LATE (lastDate), IDEMPOTENCY_KEY_REQUIRED, VALIDATION_FAILED.',
  })
  async requestLeaveCancellation(
    @Param() params: RequestIdParamDto,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: CancellationInputDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { cancellation, replayed } = await this.requests.requestCancellation(
      activeCompanyId(),
      params.id,
      requireIdempotencyKey(key),
      body.reason,
    );
    if (replayed) {
      reply.status(200);
    }
    return this.views.cancellationView(cancellation);
  }

  @Put(':id/attachment')
  @RequirePermission('leave.request.create')
  @ApiOperation({
    summary: 'Replace or remove the attachment',
    description: 'The requester, while pending.',
  })
  @ZodResponse({ status: 200, type: LeaveRequestDetailDto, description: 'The request.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN.`,
    404: 'NOT_FOUND.',
    409: 'LEAVE_REQUEST_NOT_PENDING.',
    422: 'LEAVE_ATTACHMENT_REQUIRED, LEAVE_ATTACHMENT_NOT_ALLOWED, ATTACHMENT_INVALID.',
  })
  async replaceLeaveAttachment(
    @Param() params: RequestIdParamDto,
    @Body() body: AttachmentInputDto,
  ) {
    const companyId = activeCompanyId();
    return this.views.detail(
      companyId,
      await this.requests.replaceAttachment(companyId, params.id, body.fileId),
    );
  }

  @Post(':id/hr-cancel')
  @HttpCode(200)
  @RequirePermission('leave.request.manage')
  @ApiOperation({
    summary: 'Cancel a leave request as HR',
    description:
      '"Batalkan cuti" (LEV-08): a pending request is cancelled through the approval engine ' +
      '(the HR user, reason admin); an approved one directly, after its pending cancellation is ' +
      'cancelled: a full reversal, inactive days and `cancelKind: hr`. The employee gets ' +
      '`leave.request.cancelled_by_hr`.',
  })
  @ZodResponse({ status: 200, type: LeaveRequestDetailDto, description: 'Cancelled.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN (needs leave.request.manage).`,
    404: 'NOT_FOUND.',
    409: 'LEAVE_REQUEST_NOT_CANCELLABLE (rejected or cancelled), APPROVAL_ALREADY_DECIDED.',
    422: 'VALIDATION_FAILED.',
  })
  async hrCancelLeaveRequest(@Param() params: RequestIdParamDto, @Body() body: HrCancelDto) {
    const companyId = activeCompanyId();
    return this.views.detail(companyId, await this.hr.cancel(companyId, params.id, body.reason));
  }

  @Get(':id/attachment')
  @ApiOperation({
    summary: 'Download the attachment',
    description: 'A presigned URL valid for 5 minutes, for whoever may read the request.',
  })
  @ZodResponse({ status: 200, type: RequestAttachmentUrlDto, description: 'The URL.' })
  @ApiProblems({ 403: TENANT, 404: 'NOT_FOUND (no such request you may read, or no attachment).' })
  async getLeaveAttachment(@Param() params: RequestIdParamDto) {
    const companyId = activeCompanyId();
    const request = await this.requests.requireRow(companyId, params.id);
    await this.views.requireVisible(companyId, request);
    return this.requests.attachmentUrl(companyId, request);
  }
}

/** Withdrawing a pending cancellation (LEV-05). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-cancellations', version: '1' })
export class LeaveCancellationsController {
  constructor(
    private readonly requests: LeaveRequestsService,
    private readonly views: LeaveRequestViews,
  ) {}

  @Post(':id/withdraw')
  @HttpCode(200)
  @RequirePermission('leave.request.create')
  @ApiOperation({
    summary: 'Withdraw my pending cancellation',
    description: '"Tarik permintaan pembatalan".',
  })
  @ZodResponse({ status: 200, type: LeaveCancellationDto, description: 'Withdrawn.' })
  @ApiProblems({
    403: `${TENANT}, or FORBIDDEN.`,
    404: 'NOT_FOUND.',
    409: 'LEAVE_CANCELLATION_NOT_PENDING, APPROVAL_ALREADY_DECIDED.',
  })
  async withdrawLeaveCancellation(@Param() params: RequestIdParamDto) {
    return this.views.cancellationView(
      await this.requests.withdrawCancellation(activeCompanyId(), params.id),
    );
  }
}

import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { ApprovalViewers } from '../../approvals/instances/approval-viewers';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { EXPORT_CONTENT_TYPES } from '../../common/export/sheet-export';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { LeaveLedgerRow } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { contentDisposition } from '../../platform/storage/file-purposes';
import { MyLeaveBalancesDto, MyLeaveBalancesQueryDto } from '../balances/balance.schemas';
import { LeaveBalancesService } from '../balances/leave-balances.service';
import { LeaveLedgerViews } from '../ledger/leave-ledger-views';
import { LeaveReportExporter } from '../reports/leave-report-exporter';
import {
  LeavePreviewDto,
  LeavePreviewInputDto,
  LeaveRequestDetailDto,
} from '../requests/leave-request.schemas';
import { LeaveRequestViews } from '../requests/leave-request-views';
import { requireIdempotencyKey, toLeavePreview } from '../requests/leave-requests.controller';
import { LeaveAdjustmentsService } from './leave-adjustments.service';
import {
  AdjustmentResultDto,
  AdminEmployeeParamDto,
  BalanceOverviewPageDto,
  BalanceOverviewQueryDto,
  BulkGrantInputDto,
  BulkGrantPreviewDto,
  BulkGrantPreviewInputDto,
  BulkGrantResultDto,
  CreateAdjustmentDto,
  LeaveReportExportQueryDto,
  LeaveReportViewParamDto,
  LedgerListPageDto,
  LedgerListQueryDto,
  RecordLeaveDto,
} from './leave-admin.schemas';
import { LeaveAdminViews, type LedgerListRow } from './leave-admin-views';
import { LeaveBulkGrantsService } from './leave-bulk-grants.service';
import { LeaveHrService } from './leave-hr.service';

const TENANT = 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id)';
const needs = (permission: string) => `${TENANT}, or FORBIDDEN (needs ${permission}).`;
const PERIOD =
  'DATE_RANGE_INVALID (field from), DATE_RANGE_TOO_LONG (field to: over 12 months), ' +
  'INVALID_CURSOR or VALIDATION_FAILED.';
const RULES =
  'LEAVE_TYPE_UNAVAILABLE, LEAVE_NOT_ELIGIBLE (eligibleFrom), LEAVE_RANGE_INVALID, ' +
  'LEAVE_RANGE_TOO_LONG, LEAVE_OUTSIDE_EMPLOYMENT (joinDate, endDate), LEAVE_BEFORE_START_DATE ' +
  '(leaveStartDate), LEAVE_HALF_DAY_NOT_ALLOWED, LEAVE_NO_WORKING_DAYS, LEAVE_MAX_DAYS_EXCEEDED ' +
  '(maxDays), LEAVE_PERIOD_LIMIT_EXCEEDED (limitDays, usedDays, unit), ' +
  'LEAVE_ATTACHMENT_NOT_ALLOWED, ATTACHMENT_INVALID, HANDOVER_INVALID, ' +
  'LEAVE_BALANCE_INSUFFICIENT (periodStart, available, requested), IDEMPOTENCY_KEY_REQUIRED, ' +
  'VALIDATION_FAILED';
const BULK =
  'LEAVE_TYPE_NOT_FOUND or LEAVE_TYPE_NOT_TRACKED (leaveTypeId), LEAVE_POLICY_NO_GRANT (mode), ' +
  'EMPLOYEE_NOT_FOUND (employeeIds), BULK_GRANT_TOO_MANY (count, maxEmployees), VALIDATION_FAILED';

export function toLedgerEntry(row: LeaveLedgerRow) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    leaveTypeId: row.leaveTypeId,
    period: { start: row.periodStart, end: row.periodEnd },
    entryType: row.entryType,
    days: row.days,
    effectiveDate: row.effectiveDate,
    reasonCode: row.reasonCode,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

function toLedgerListRow(item: LedgerListRow) {
  const { row } = item;
  return {
    id: row.id,
    employee: item.employee,
    leaveType: item.leaveType,
    period: { start: row.periodStart, end: row.periodEnd },
    entryType: row.entryType,
    days: row.days,
    effectiveDate: row.effectiveDate,
    expiresOn: row.expiresOn,
    reasonCode: row.reasonCode,
    note: row.note,
    label: item.label,
    leaveRequestId: row.leaveRequestId,
    bulkGrantId: row.bulkGrantId,
    balanceImportId: row.balanceImportId,
    createdAt: row.createdAt.toISOString(),
    createdBy: item.createdBy,
  };
}

/**
 * HR leave administration (LEV-08, "Kelola"): the "Saldo" and "Mutasi" views, an employee's
 * balances, adjustments, HR-recorded leave and its preview, bulk grants and the exports.
 * "Pengajuan" and "Batalkan cuti" live on `/leave-requests`, the import on
 * `/leave-balance-imports`.
 */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave', version: '1' })
export class LeaveAdminController {
  constructor(
    private readonly views: LeaveAdminViews,
    private readonly balances: LeaveBalancesService,
    private readonly ledgerViews: LeaveLedgerViews,
    private readonly requestViews: LeaveRequestViews,
    private readonly adjustments: LeaveAdjustmentsService,
    private readonly hr: LeaveHrService,
    private readonly bulk: LeaveBulkGrantsService,
    private readonly exporter: LeaveReportExporter,
    private readonly viewers: ApprovalViewers,
  ) {}

  @Get('balances')
  @RequirePermission('leave.balance.read')
  @ApiOperation({
    summary: 'The leave balance overview',
    description:
      '"Saldo": one row per employment for one tracked type and leave year, by name, with the ' +
      'LEV-06 numbers. Lists the employments of the status (active by default) whose employment ' +
      'type is eligible for the type or that have rows of it. An ended employment shows the ' +
      'leave year of its end date (`final`: "Saldo akhir").',
  })
  @ZodResponse({ status: 200, type: BalanceOverviewPageDto, description: 'One page.' })
  @ApiProblems({
    403: needs('leave.balance.read'),
    422: 'LEAVE_TYPE_NOT_TRACKED (leaveTypeId), INVALID_CURSOR or VALIDATION_FAILED.',
  })
  async listLeaveBalances(@Query() query: BalanceOverviewQueryDto) {
    const page = await this.views.balancePage(activeCompanyId(), query, query);
    const type = page.leaveType;
    return {
      leaveType: {
        id: type.id,
        code: type.code,
        name: type.name,
        color: type.color,
        category: type.category,
      },
      data: page.data,
      nextCursor: page.nextCursor,
    };
  }

  @Get('ledger')
  @RequirePermission('leave.balance.read')
  @ApiOperation({
    summary: 'The leave ledger of the company',
    description:
      '"Mutasi": the ledger rows dated in the period (at most 12 months), newest first, with ' +
      'labels in the caller’s language.',
  })
  @ZodResponse({ status: 200, type: LedgerListPageDto, description: 'One page.' })
  @ApiProblems({ 403: needs('leave.balance.read'), 422: PERIOD })
  async listLeaveLedger(@Query() query: LedgerListQueryDto) {
    const viewer = await this.viewers.current();
    const page = await this.views.ledgerPage(activeCompanyId(), query, query, viewer.locale);
    return { data: page.data.map(toLedgerListRow), nextCursor: page.nextCursor };
  }

  @Get('employees/:id/balances')
  @RequirePermission('leave.balance.read')
  @ApiOperation({
    summary: 'An employee’s leave balances',
    description:
      'As `/me/leave/balances`. For an ended employment the default leave year is the one of ' +
      'its end date.',
  })
  @ZodResponse({ status: 200, type: MyLeaveBalancesDto, description: 'The balances.' })
  @ApiProblems({ 403: needs('leave.balance.read'), 404: 'NOT_FOUND.', 422: 'VALIDATION_FAILED.' })
  async listEmployeeLeaveBalances(
    @Param() params: AdminEmployeeParamDto,
    @Query() query: MyLeaveBalancesQueryDto,
  ) {
    const companyId = activeCompanyId();
    const employee = await this.ledgerViews.employee(companyId, params.id);
    const periodDate =
      query.periodStart ??
      (employee.status === 'ended' && employee.endDate !== null ? employee.endDate : undefined);
    return this.balances.ofEmployee(companyId, employee, {
      ...(periodDate === undefined ? {} : { periodDate }),
    });
  }

  @Post('employees/:id/adjustments')
  @HttpCode(201)
  @RequirePermission('leave.balance.adjust')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Adjust a leave balance',
    description:
      '"Sesuaikan saldo": one `adjustment` row in the leave year, `leave.balance.adjusted` for ' +
      'the employee (active employments). A balance below the negative limit is allowed; the ' +
      'web asks first. The same key and payload again answers 200 with the original.',
  })
  @ZodResponse({ status: 201, type: AdjustmentResultDto, description: 'Written.' })
  @ApiResponse({ status: 200, type: AdjustmentResultDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: needs('leave.balance.adjust'),
    404: 'NOT_FOUND: no such employee.',
    409:
      'LEAVE_PERIOD_CLOSED (periodStart: a leave year before the current one, or before the end ' +
      'date’s for an ended employment), OPENING_BALANCE_EXISTS, IDEMPOTENCY_KEY_REUSED.',
    422:
      'LEAVE_TYPE_NOT_FOUND or LEAVE_TYPE_NOT_TRACKED (leaveTypeId), LEAVE_PERIOD_INVALID ' +
      '(periodStart: after the next leave year), LEAVE_ADJUSTMENT_REASON_INVALID (reasonCode: an ' +
      'ended employment takes payout or correction), IDEMPOTENCY_KEY_REQUIRED, VALIDATION_FAILED.',
  })
  async adjustLeaveBalance(
    @Param() params: AdminEmployeeParamDto,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: CreateAdjustmentDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.adjustments.adjust(
      activeCompanyId(),
      params.id,
      requireIdempotencyKey(key),
      body,
    );
    if (result.replayed) {
      reply.status(200);
    }
    return { entry: toLedgerEntry(result.entry), balance: result.balance };
  }

  @Post('employees/:id/leave-requests')
  @HttpCode(201)
  @RequirePermission('leave.request.manage')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Record leave for an employee',
    description:
      '"Catat cuti pegawai": the LEV-04 rules without notice, backdating and the attachment ' +
      'requirement (a type without self-service is allowed); an approved request with ' +
      '`origin: hr`, no approval instance, its usage and the attendance recompute; ' +
      '`leave.request.recorded` for the employee. The same key and payload answers 200.',
  })
  @ZodResponse({ status: 201, type: LeaveRequestDetailDto, description: 'Recorded.' })
  @ApiResponse({ status: 200, type: LeaveRequestDetailDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: needs('leave.request.manage'),
    404: 'NOT_FOUND: no such employee.',
    409: 'EMPLOYMENT_ENDED, LEAVE_OVERLAP (conflicts: [{ requestId, date }]), IDEMPOTENCY_KEY_REUSED.',
    422: RULES,
  })
  async recordEmployeeLeave(
    @Param() params: AdminEmployeeParamDto,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: RecordLeaveDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const companyId = activeCompanyId();
    const { hrNote, ...input } = body;
    const { request, replayed } = await this.hr.record(
      companyId,
      params.id,
      requireIdempotencyKey(key),
      { ...input, halfDayPart: input.halfDayPart ?? null },
      hrNote,
    );
    if (replayed) {
      reply.status(200);
    }
    return this.requestViews.detail(companyId, request);
  }

  @Post('employees/:id/leave-requests/preview')
  @HttpCode(200)
  @RequirePermission('leave.request.manage')
  @ApiOperation({
    summary: 'Preview leave recorded for an employee',
    description:
      'The LEV-04 preview of "Catat cuti pegawai" for the employee, with the rules of ' +
      '`POST /leave/employees/{id}/leave-requests`: no notice, backdating or attachment ' +
      'requirement (`attachment.required` is false), and a type without self-service is ' +
      'allowed. Reads only.',
  })
  @ZodResponse({ status: 200, type: LeavePreviewDto, description: 'The preview.' })
  @ApiProblems({
    403: needs('leave.request.manage'),
    404: 'NOT_FOUND: no such employee.',
    409: 'EMPLOYMENT_ENDED.',
    422: 'LEAVE_TYPE_UNAVAILABLE, VALIDATION_FAILED.',
  })
  async previewEmployeeLeaveRequest(
    @Param() params: AdminEmployeeParamDto,
    @Body() body: LeavePreviewInputDto,
  ) {
    return toLeavePreview(
      await this.hr.preview(activeCompanyId(), params.id, {
        ...body,
        halfDayPart: body.halfDayPart ?? null,
      }),
    );
  }

  @Post('bulk-grants/preview')
  @HttpCode(200)
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Preview a bulk grant',
    description:
      'Each selected employee (the picker, a department’s active employees, or every active ' +
      'one; at most 1,000) with their days or a skip reason, by name.',
  })
  @ZodResponse({ status: 200, type: BulkGrantPreviewDto, description: 'The preview.' })
  @ApiProblems({ 403: needs('leave.balance.adjust'), 422: `${BULK}.` })
  async previewLeaveBulkGrant(@Body() body: BulkGrantPreviewInputDto) {
    const items = await this.bulk.preview(activeCompanyId(), body);
    const view = items.map((item) => ({
      employeeId: item.employee.id,
      employeeNo: item.employee.employeeNo,
      fullName: item.fullName,
      period: item.period,
      days: item.plan.kind === 'grant' ? item.plan.days : null,
      skipReason: item.plan.kind === 'skip' ? item.plan.reason : null,
    }));
    const granted = view.filter((item) => item.skipReason === null).length;
    return { items: view, granted, skipped: view.length - granted };
  }

  @Post('bulk-grants')
  @HttpCode(201)
  @RequirePermission('leave.balance.adjust')
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: '1 to 128 visible ASCII characters.',
  })
  @ApiOperation({
    summary: 'Grant leave in bulk',
    description:
      'In one transaction: policy mode writes the accrual tick’s own grants (the tick never ' +
      'writes them again) and notifies nobody; fixed mode writes `extra_grant` adjustments and ' +
      '`leave.balance.adjusted` in the app only. The same key and payload answers 200.',
  })
  @ZodResponse({ status: 201, type: BulkGrantResultDto, description: 'Granted.' })
  @ApiResponse({ status: 200, type: BulkGrantResultDto.Output, description: 'A replay.' })
  @ApiProblems({
    403: needs('leave.balance.adjust'),
    409: 'IDEMPOTENCY_KEY_REUSED.',
    422: `BULK_GRANT_EMPTY (no employee would receive days), ${BULK}, IDEMPOTENCY_KEY_REQUIRED.`,
  })
  async createLeaveBulkGrant(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: BulkGrantInputDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { grant, replayed } = await this.bulk.create(
      activeCompanyId(),
      requireIdempotencyKey(key),
      body,
    );
    if (replayed) {
      reply.status(200);
    }
    return { id: grant.id, granted: grant.employeeCount, skipped: grant.skippedCount };
  }

  @Get('reports/:view/export')
  @RequirePermission('leave.report.export')
  @ApiOperation({
    summary: 'Export a HR leave view',
    description:
      'The view with its filters as XLSX or CSV (UTF-8 with a BOM; formula-like text prefixed ' +
      "with an apostrophe), in the caller's language (`users.locale`), named for example " +
      '`cuti-saldo-DF-2026.xlsx`, `cuti-pengajuan-DF-2026-12.csv` or ' +
      '`cuti-mutasi-DF-2026-12.xlsx`. requests and ledger need `from` and `to`. At most 100,000 ' +
      'rows. Audited as leave_report · export with the view, filters, format and row count.',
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
    403: needs('leave.report.export'),
    422:
      'EXPORT_TOO_LARGE (rowCount, maxRows), DATE_RANGE_REQUIRED (from or to), ' +
      `LEAVE_TYPE_NOT_TRACKED (leaveTypeId), ${PERIOD}`,
  })
  async exportLeaveReport(
    @Param() params: LeaveReportViewParamDto,
    @Query() query: LeaveReportExportQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    const { format, ...filters } = query;
    const file = await this.exporter.export(activeCompanyId(), params.view, filters, format);
    reply
      .header('content-type', file.contentType)
      .header('content-disposition', contentDisposition('attachment', file.fileName))
      .header('cache-control', 'no-store');
    return file.body;
  }
}

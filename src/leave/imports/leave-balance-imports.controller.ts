import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { LeaveBalanceImportRow, LeaveBalanceImportRowRecord } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { contentDisposition } from '../../platform/storage/file-purposes';
import {
  LeaveBalanceImportDto,
  LeaveBalanceImportIdParamDto,
  LeaveBalanceImportListDto,
  LeaveBalanceImportRowListDto,
  LeaveBalanceTemplateQueryDto,
  ListLeaveBalanceImportRowsQueryDto,
  ListLeaveBalanceImportsQueryDto,
  StartLeaveBalanceImportDto,
} from './leave-balance-import.schemas';
import { LeaveBalanceImportsService } from './leave-balance-imports.service';

const ADJUST =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN (needs ' +
  'leave.balance.adjust).';
const NOT_FOUND = 'NOT_FOUND: no such import in this company.';

function toImport(row: LeaveBalanceImportRow) {
  return {
    id: row.id,
    fileId: row.fileId,
    format: row.format,
    status: row.status,
    totalRows: row.totalRows,
    validRows: row.validRows,
    invalidRows: row.invalidRows,
    processedRows: row.processedRows,
    importedRows: row.importedRows,
    skippedRows: row.skippedRows,
    errorCode: row.errorCode,
    errorDetail: row.errorDetail,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    confirmedBy: row.confirmedBy,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

function toImportRow(row: LeaveBalanceImportRowRecord) {
  return {
    id: row.id,
    rowNo: row.rowNo,
    status: row.status,
    values: row.data.values,
    errors: row.errors,
    employeeId: row.employeeId,
    leaveTypeId: row.leaveTypeId,
  };
}

/** The opening-balance import of the active company (LEV-08 "Impor saldo awal", as PPL-04). */
@ApiTags('leave')
@TenantScoped()
@Controller({ path: 'leave-balance-imports', version: '1' })
export class LeaveBalanceImportsController {
  constructor(private readonly imports: LeaveBalanceImportsService) {}

  @Get('template')
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Download the opening-balance template',
    description:
      'XLSX: the "Saldo" sheet (header and an example row) and the "Petunjuk" sheet (rules, the ' +
      'leave start date and the tracked type codes). CSV: the header and the example row ' +
      '(UTF-8 with a BOM). Columns: nomor_pegawai, kode_cuti, saldo, saldo_terbawa, ' +
      'terbawa_berlaku_sampai, catatan.',
  })
  @ApiProduces('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv')
  @ApiOkResponse({
    description: 'The template file.',
    content: {
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
        schema: { type: 'string', format: 'binary' },
      },
      'text/csv': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiProblems({ 403: ADJUST, 422: 'VALIDATION_FAILED.' })
  async getLeaveBalanceImportTemplate(
    @Query() query: LeaveBalanceTemplateQueryDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    const file = await this.imports.template(activeCompanyId(), query.format);
    reply
      .header('content-type', file.contentType)
      .header('content-disposition', contentDisposition('attachment', file.fileName))
      .header('cache-control', 'no-store');
    return file.body;
  }

  @Get()
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({ summary: 'List opening-balance imports', description: 'Newest first.' })
  @ZodResponse({ status: 200, type: LeaveBalanceImportListDto, description: 'One page.' })
  @ApiProblems({ 403: ADJUST, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listLeaveBalanceImports(@Query() query: ListLeaveBalanceImportsQueryDto) {
    const page = await this.imports.list(activeCompanyId(), query);
    return { data: page.data.map(toImport), nextCursor: page.nextCursor };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Start an opening-balance import',
    description:
      'Validates an uploaded `import` file in the background (`leave.imports.validate`). A ' +
      'validated import not confirmed yet is cancelled; a running one without progress for 30 ' +
      'minutes is failed with IMPORT_STALLED.',
  })
  @ZodResponse({ status: 201, type: LeaveBalanceImportDto, description: 'The import.' })
  @ApiProblems({
    403: ADJUST,
    409: 'IMPORT_IN_PROGRESS: another import is validating or importing.',
    422: 'FILE_NOT_FOUND (fileId), or VALIDATION_FAILED.',
  })
  async startLeaveBalanceImport(@Body() body: StartLeaveBalanceImportDto) {
    return toImport(await this.imports.start(activeCompanyId(), body.fileId));
  }

  @Get(':id')
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Get an opening-balance import',
    description:
      'Status, counts and progress. A running import without progress for 30 minutes is failed ' +
      'with IMPORT_STALLED.',
  })
  @ZodResponse({ status: 200, type: LeaveBalanceImportDto, description: 'The import.' })
  @ApiProblems({ 403: ADJUST, 404: NOT_FOUND })
  async getLeaveBalanceImport(@Param() params: LeaveBalanceImportIdParamDto) {
    return toImport(await this.imports.get(activeCompanyId(), params.id));
  }

  @Get(':id/rows')
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'List the rows of an opening-balance import',
    description: 'In file order.',
  })
  @ZodResponse({ status: 200, type: LeaveBalanceImportRowListDto, description: 'One page.' })
  @ApiProblems({ 403: ADJUST, 404: NOT_FOUND, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listLeaveBalanceImportRows(
    @Param() params: LeaveBalanceImportIdParamDto,
    @Query() query: ListLeaveBalanceImportRowsQueryDto,
  ) {
    const page = await this.imports.rows(activeCompanyId(), params.id, query);
    return { data: page.data.map(toImportRow), nextCursor: page.nextCursor };
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Confirm an opening-balance import',
    description:
      'Writes the valid rows in the background (`leave.imports.commit`): an `opening_balance` ' +
      'adjustment and a carry-over per row, in the leave year of the leave start date.',
  })
  @ZodResponse({ status: 200, type: LeaveBalanceImportDto, description: 'The import.' })
  @ApiProblems({
    403: ADJUST,
    404: NOT_FOUND,
    409: 'IMPORT_NOT_VALIDATED (with status), or IMPORT_NO_VALID_ROWS.',
  })
  async confirmLeaveBalanceImport(@Param() params: LeaveBalanceImportIdParamDto) {
    return toImport(await this.imports.confirm(activeCompanyId(), params.id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Cancel an opening-balance import',
    description: 'Before it is confirmed: while validating or validated.',
  })
  @ZodResponse({ status: 200, type: LeaveBalanceImportDto, description: 'The import.' })
  @ApiProblems({ 403: ADJUST, 404: NOT_FOUND, 409: 'IMPORT_NOT_CANCELLABLE (with status).' })
  async cancelLeaveBalanceImport(@Param() params: LeaveBalanceImportIdParamDto) {
    return toImport(await this.imports.cancel(activeCompanyId(), params.id));
  }

  @Get(':id/error-report')
  @RequirePermission('leave.balance.adjust')
  @ApiOperation({
    summary: 'Download the opening-balance error report',
    description:
      'UTF-8 CSV with a BOM: the original columns plus `kesalahan` for the invalid and skipped ' +
      'rows, in the language of the caller (`users.locale`). Cells that look like formulas are ' +
      'prefixed with an apostrophe.',
  })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'The report.',
    content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiProblems({ 403: ADJUST, 404: NOT_FOUND })
  async getLeaveBalanceImportErrorReport(
    @Param() params: LeaveBalanceImportIdParamDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string> {
    const report = await this.imports.errorReport(activeCompanyId(), params.id);
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', contentDisposition('attachment', report.fileName))
      .header('cache-control', 'no-store');
    return report.csv;
  }
}

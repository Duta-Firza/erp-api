import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import type { EmployeeImportRow, EmployeeImportRowRecord } from '../../db/schema';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { contentDisposition } from '../../platform/storage/file-purposes';
import {
  ConfirmEmployeeImportDto,
  EmployeeImportDto,
  EmployeeImportIdParamDto,
  EmployeeImportListDto,
  EmployeeImportRowListDto,
  EmployeeImportTemplateQueryDto,
  ListEmployeeImportRowsQueryDto,
  ListEmployeeImportsQueryDto,
  StartEmployeeImportDto,
} from './employee-import.schemas';
import { EmployeeImportsService } from './employee-imports.service';

const MANAGE =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN (needs ' +
  'people.employee.manage).';
const NOT_FOUND = 'NOT_FOUND: no such import in this company.';

function toImport(row: EmployeeImportRow) {
  return {
    id: row.id,
    fileId: row.fileId,
    format: row.format,
    status: row.status,
    totalRows: row.totalRows,
    validRows: row.validRows,
    invalidRows: row.invalidRows,
    linkedRows: row.linkedRows,
    processedRows: row.processedRows,
    createdRows: row.createdRows,
    skippedRows: row.skippedRows,
    sendInvitations: row.sendInvitations,
    invitedRows: row.invitedRows,
    errorCode: row.errorCode,
    errorDetail: row.errorDetail,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    confirmedBy: row.confirmedBy,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

function toImportRow(row: EmployeeImportRowRecord) {
  return {
    id: row.id,
    rowNo: row.rowNo,
    status: row.status,
    values: row.data.values,
    errors: row.errors,
    linkedAccount: row.linkedAccount,
    employeeId: row.employeeId,
  };
}

/** Bulk employee import of the active company (PPL-04). */
@ApiTags('employee-imports')
@TenantScoped()
@Controller({ path: 'employee-imports', version: '1' })
export class EmployeeImportsController {
  constructor(private readonly imports: EmployeeImportsService) {}

  @Get('template')
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Download the import template',
    description:
      'XLSX: the "Pegawai" sheet (header and an example row) and the "Petunjuk" sheet (rules, ' +
      'the active department, position and location codes, the accepted labels). CSV: the ' +
      'header and the example row (UTF-8 with a BOM).',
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
  @ApiProblems({ 403: MANAGE, 422: 'VALIDATION_FAILED.' })
  async getEmployeeImportTemplate(
    @Query() query: EmployeeImportTemplateQueryDto,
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
  @RequirePermission('people.employee.manage')
  @ApiOperation({ summary: 'List imports', description: 'Newest first.' })
  @ZodResponse({ status: 200, type: EmployeeImportListDto, description: 'One page.' })
  @ApiProblems({ 403: MANAGE, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listEmployeeImports(@Query() query: ListEmployeeImportsQueryDto) {
    const page = await this.imports.list(activeCompanyId(), query);
    return { data: page.data.map(toImport), nextCursor: page.nextCursor };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Start an import',
    description:
      'Validates an uploaded `import` file in the background (status validating, then ' +
      'validated or failed). A validated import that was not confirmed yet is cancelled; a ' +
      'running one without progress for 30 minutes is failed with IMPORT_STALLED.',
  })
  @ZodResponse({ status: 201, type: EmployeeImportDto, description: 'The import.' })
  @ApiProblems({
    403: MANAGE,
    409: 'IMPORT_IN_PROGRESS: another import is validating or importing.',
    422: 'FILE_NOT_FOUND (fileId), or VALIDATION_FAILED.',
  })
  async startEmployeeImport(@Body() body: StartEmployeeImportDto) {
    return toImport(await this.imports.start(activeCompanyId(), body.fileId));
  }

  @Get(':id')
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Get an import',
    description:
      'Status, counts and progress. A validating or importing import without progress for 30 ' +
      'minutes is failed with IMPORT_STALLED.',
  })
  @ZodResponse({ status: 200, type: EmployeeImportDto, description: 'The import.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND })
  async getEmployeeImport(@Param() params: EmployeeImportIdParamDto) {
    return toImport(await this.imports.get(activeCompanyId(), params.id));
  }

  @Get(':id/rows')
  @RequirePermission('people.employee.manage')
  @ApiOperation({ summary: 'List the rows of an import', description: 'In file order.' })
  @ZodResponse({ status: 200, type: EmployeeImportRowListDto, description: 'One page.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listEmployeeImportRows(
    @Param() params: EmployeeImportIdParamDto,
    @Query() query: ListEmployeeImportRowsQueryDto,
  ) {
    const page = await this.imports.rows(activeCompanyId(), params.id, query);
    return { data: page.data.map(toImportRow), nextCursor: page.nextCursor };
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Confirm an import',
    description: 'Imports the valid rows in the background (status importing, then completed).',
  })
  @ZodResponse({ status: 200, type: EmployeeImportDto, description: 'The import.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'IMPORT_NOT_VALIDATED (with status), or IMPORT_NO_VALID_ROWS.',
    422: 'VALIDATION_FAILED.',
  })
  async confirmEmployeeImport(
    @Param() params: EmployeeImportIdParamDto,
    @Body() body: ConfirmEmployeeImportDto,
  ) {
    return toImport(await this.imports.confirm(activeCompanyId(), params.id, body.sendInvitations));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Cancel an import',
    description: 'Before it is confirmed: while validating or validated.',
  })
  @ZodResponse({ status: 200, type: EmployeeImportDto, description: 'The import.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    409: 'IMPORT_NOT_CANCELLABLE (with status).',
  })
  async cancelEmployeeImport(@Param() params: EmployeeImportIdParamDto) {
    return toImport(await this.imports.cancel(activeCompanyId(), params.id));
  }

  @Get(':id/error-report')
  @RequirePermission('people.employee.manage')
  @ApiOperation({
    summary: 'Download the error report',
    description:
      'UTF-8 CSV with a BOM: the original columns plus `kesalahan` for the invalid and skipped ' +
      'rows. `kesalahan` is text in the language of the caller (`users.locale`): ' +
      '`<column>: <message>` joined by `; `. Cells that look like formulas are prefixed with an ' +
      'apostrophe.',
  })
  @ApiProduces('text/csv')
  @ApiOkResponse({
    description: 'The report.',
    content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } },
  })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND })
  async getEmployeeImportErrorReport(
    @Param() params: EmployeeImportIdParamDto,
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

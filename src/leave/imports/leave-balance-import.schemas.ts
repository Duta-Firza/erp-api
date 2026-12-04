import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema } from '../../common/schemas/common.schemas';
import {
  BALANCE_IMPORT_COLUMNS,
  BALANCE_IMPORT_ROW_ERROR_CODES,
  LEAVE_BALANCE_IMPORT_ERROR_CODES,
  LEAVE_BALANCE_IMPORT_FORMATS,
  LEAVE_BALANCE_IMPORT_ROW_STATUSES,
  LEAVE_BALANCE_IMPORT_STATUSES,
} from '../../db/schema';

export const leaveBalanceImportSchema = z
  .object({
    id: z.uuid(),
    fileId: z.uuid(),
    format: z.enum(LEAVE_BALANCE_IMPORT_FORMATS).meta({ id: 'LeaveBalanceImportFormat' }),
    status: z.enum(LEAVE_BALANCE_IMPORT_STATUSES).meta({
      id: 'LeaveBalanceImportStatus',
      description:
        'validating (job running), validated (preview ready), importing (job running), ' +
        'completed, failed (see errorCode), cancelled. Poll about every 2 seconds while running.',
    }),
    totalRows: z.int().meta({ description: 'Data rows in the file (empty rows left out).' }),
    validRows: z.int(),
    invalidRows: z.int(),
    processedRows: z.int().meta({
      description: 'Progress of the running job: rows validated, then rows imported.',
    }),
    importedRows: z.int(),
    skippedRows: z.int().meta({ description: 'Valid rows that failed when imported.' }),
    errorCode: z
      .enum(LEAVE_BALANCE_IMPORT_ERROR_CODES)
      .nullable()
      .meta({
        id: 'LeaveBalanceImportErrorCode',
        description:
          'Why the whole file failed: not a readable XLSX or UTF-8 CSV, required columns missing ' +
          '(errorDetail.missingColumns), no data row, more than 5,000 rows, an unexpected ' +
          'failure, or a job without progress for 30 minutes (IMPORT_STALLED).',
      }),
    errorDetail: z.record(z.string(), z.unknown()).nullable(),
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
    confirmedAt: instantSchema.nullable(),
    confirmedBy: z.uuid().nullable(),
    completedAt: instantSchema.nullable(),
  })
  .meta({ id: 'LeaveBalanceImport', description: 'An opening-balance import (LEV-08).' });

export const leaveBalanceImportListSchema = paginatedSchema(
  leaveBalanceImportSchema,
  'LeaveBalanceImportList',
);

export const balanceImportRowErrorSchema = z
  .object({
    field: z.enum(BALANCE_IMPORT_COLUMNS).meta({ id: 'BalanceImportColumn' }),
    code: z.enum(BALANCE_IMPORT_ROW_ERROR_CODES).meta({
      id: 'BalanceImportRowErrorCode',
      description: 'Translated by the web; the API sends no text.',
    }),
  })
  .meta({ id: 'BalanceImportRowError' });

export const leaveBalanceImportRowSchema = z
  .object({
    id: z.uuid(),
    rowNo: z.int().meta({ description: 'The spreadsheet row (the header is row 1).' }),
    status: z.enum(LEAVE_BALANCE_IMPORT_ROW_STATUSES).meta({
      id: 'LeaveBalanceImportRowStatus',
      description: 'valid, invalid, imported or skipped (failed on import).',
    }),
    values: z.record(z.enum(BALANCE_IMPORT_COLUMNS), z.string().nullable()).meta({
      id: 'BalanceImportRowValues',
      description:
        'Normalized values by column: numbers as decimal text with a dot, YYYY-MM-DD dates, ' +
        'upper-case type codes; null when empty or invalid.',
    }),
    errors: z.array(balanceImportRowErrorSchema),
    employeeId: z.uuid().nullable(),
    leaveTypeId: z.uuid().nullable(),
  })
  .meta({ id: 'LeaveBalanceImportRow' });

export const leaveBalanceImportRowListSchema = paginatedSchema(
  leaveBalanceImportRowSchema,
  'LeaveBalanceImportRowList',
);

export const startLeaveBalanceImportSchema = z
  .strictObject({
    fileId: z.uuid().meta({
      description:
        'A completed `import` upload of this company (XLSX or CSV, at most 5 MB), not used by ' +
        'another import (FILE_NOT_FOUND).',
    }),
  })
  .meta({ id: 'StartLeaveBalanceImportRequest' });

export const listLeaveBalanceImportRowsQuerySchema = z
  .strictObject({
    status: z.enum(LEAVE_BALANCE_IMPORT_ROW_STATUSES).optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListLeaveBalanceImportRowsQuery' });

export const listLeaveBalanceImportsQuerySchema = z
  .strictObject({ ...paginationQueryShape })
  .meta({ id: 'ListLeaveBalanceImportsQuery' });

export const leaveBalanceTemplateQuerySchema = z
  .strictObject({ format: z.enum(LEAVE_BALANCE_IMPORT_FORMATS).default('xlsx') })
  .meta({ id: 'LeaveBalanceImportTemplateQuery' });

export const leaveBalanceImportIdParamSchema = z.strictObject({ id: z.uuid() });

export class LeaveBalanceImportDto extends createZodDto(leaveBalanceImportSchema) {}
export class LeaveBalanceImportListDto extends createZodDto(leaveBalanceImportListSchema) {}
export class LeaveBalanceImportRowListDto extends createZodDto(leaveBalanceImportRowListSchema) {}
export class StartLeaveBalanceImportDto extends createZodDto(startLeaveBalanceImportSchema) {}
export class ListLeaveBalanceImportRowsQueryDto extends createZodDto(
  listLeaveBalanceImportRowsQuerySchema,
) {}
export class ListLeaveBalanceImportsQueryDto extends createZodDto(
  listLeaveBalanceImportsQuerySchema,
) {}
export class LeaveBalanceTemplateQueryDto extends createZodDto(leaveBalanceTemplateQuerySchema) {}
export class LeaveBalanceImportIdParamDto extends createZodDto(leaveBalanceImportIdParamSchema) {}

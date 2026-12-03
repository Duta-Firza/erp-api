import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema } from '../../common/schemas/common.schemas';
import {
  EMPLOYEE_IMPORT_ERROR_CODES,
  EMPLOYEE_IMPORT_FORMATS,
  EMPLOYEE_IMPORT_ROW_STATUSES,
  EMPLOYEE_IMPORT_STATUSES,
} from '../../db/schema';
import { IMPORT_COLUMNS, IMPORT_ROW_ERROR_CODES } from './import-columns';

export const employeeImportStatusSchema = z.enum(EMPLOYEE_IMPORT_STATUSES).meta({
  id: 'EmployeeImportStatus',
  description:
    'validating (job running), validated (preview ready), importing (job running), completed, ' +
    'failed (see errorCode), cancelled. Poll about every 2 seconds while validating or importing.',
});

export const employeeImportSchema = z
  .object({
    id: z.uuid(),
    fileId: z.uuid(),
    format: z.enum(EMPLOYEE_IMPORT_FORMATS).meta({ id: 'EmployeeImportFormat' }),
    status: employeeImportStatusSchema,
    totalRows: z.int().meta({ description: 'Data rows in the file (empty rows left out).' }),
    validRows: z.int(),
    invalidRows: z.int(),
    linkedRows: z.int().meta({ description: 'Valid rows that link an existing account.' }),
    processedRows: z.int().meta({
      description: 'Progress of the running job: rows validated, then rows imported.',
    }),
    createdRows: z.int(),
    skippedRows: z.int().meta({ description: 'Valid rows that failed when imported.' }),
    sendInvitations: z.boolean(),
    invitedRows: z.int().meta({ description: 'Activation links sent to new accounts.' }),
    errorCode: z
      .enum(EMPLOYEE_IMPORT_ERROR_CODES)
      .nullable()
      .meta({
        id: 'EmployeeImportErrorCode',
        description:
          'Why the whole file failed: not a readable XLSX or UTF-8 CSV (also a ZIP that is not ' +
          'a workbook or unpacks too large), required columns missing (errorDetail.missingColumns), ' +
          'no data row, more than 1,000 rows, an unexpected failure, or a job that made no ' +
          'progress for 30 minutes (IMPORT_STALLED).',
      }),
    errorDetail: z.record(z.string(), z.unknown()).nullable(),
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
    confirmedAt: instantSchema.nullable(),
    confirmedBy: z.uuid().nullable(),
    completedAt: instantSchema.nullable(),
  })
  .meta({ id: 'EmployeeImport', description: 'A bulk employee import (PPL-04).' });

export const employeeImportListSchema = paginatedSchema(employeeImportSchema, 'EmployeeImportList');

export const importRowErrorSchema = z
  .object({
    field: z.enum(IMPORT_COLUMNS).meta({ id: 'ImportColumn', description: 'The column key.' }),
    code: z.enum(IMPORT_ROW_ERROR_CODES).meta({
      id: 'ImportRowErrorCode',
      description: 'Translated by the web; the API sends no text.',
    }),
  })
  .meta({ id: 'ImportRowError' });

export const employeeImportRowSchema = z
  .object({
    id: z.uuid(),
    rowNo: z.int().meta({ description: 'The spreadsheet row (the header is row 1).' }),
    status: z.enum(EMPLOYEE_IMPORT_ROW_STATUSES).meta({
      id: 'EmployeeImportRowStatus',
      description: 'valid, invalid, created or skipped (failed on import).',
    }),
    values: z.record(z.enum(IMPORT_COLUMNS), z.string().nullable()).meta({
      id: 'ImportRowValues',
      description:
        'Normalized values by column: enum codes, E.164 phones, YYYY-MM-DD dates, upper-case ' +
        'structure codes; null when empty or invalid.',
    }),
    errors: z.array(importRowErrorSchema),
    linkedAccount: z.boolean().meta({ description: 'The email belongs to an existing account.' }),
    employeeId: z.uuid().nullable().meta({ description: 'The created employee.' }),
  })
  .meta({ id: 'EmployeeImportRow' });

export const employeeImportRowListSchema = paginatedSchema(
  employeeImportRowSchema,
  'EmployeeImportRowList',
);

export const startEmployeeImportSchema = z
  .strictObject({
    fileId: z.uuid().meta({
      description:
        'A completed `import` upload of this company (XLSX or CSV, at most 5 MB), not used by ' +
        'another import (FILE_NOT_FOUND).',
    }),
  })
  .meta({ id: 'StartEmployeeImportRequest' });

export const confirmEmployeeImportSchema = z
  .strictObject({
    sendInvitations: z.boolean().meta({
      description: 'Invite the new accounts (without a password) after the import (IAM-03).',
    }),
  })
  .meta({ id: 'ConfirmEmployeeImportRequest' });

export const listEmployeeImportRowsQuerySchema = z
  .strictObject({
    status: z.enum(EMPLOYEE_IMPORT_ROW_STATUSES).optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListEmployeeImportRowsQuery' });

export const listEmployeeImportsQuerySchema = z
  .strictObject({ ...paginationQueryShape })
  .meta({ id: 'ListEmployeeImportsQuery' });

export const templateQuerySchema = z
  .strictObject({
    format: z.enum(EMPLOYEE_IMPORT_FORMATS).default('xlsx'),
  })
  .meta({ id: 'EmployeeImportTemplateQuery' });

export const employeeImportIdParamSchema = z.strictObject({ id: z.uuid() });

export class EmployeeImportDto extends createZodDto(employeeImportSchema) {}
export class EmployeeImportListDto extends createZodDto(employeeImportListSchema) {}
export class EmployeeImportRowListDto extends createZodDto(employeeImportRowListSchema) {}
export class StartEmployeeImportDto extends createZodDto(startEmployeeImportSchema) {}
export class ConfirmEmployeeImportDto extends createZodDto(confirmEmployeeImportSchema) {}
export class ListEmployeeImportRowsQueryDto extends createZodDto(
  listEmployeeImportRowsQuerySchema,
) {}
export class ListEmployeeImportsQueryDto extends createZodDto(listEmployeeImportsQuerySchema) {}
export class EmployeeImportTemplateQueryDto extends createZodDto(templateQuerySchema) {}
export class EmployeeImportIdParamDto extends createZodDto(employeeImportIdParamSchema) {}

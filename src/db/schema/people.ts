import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamptz } from './columns';
import { users } from './iam';
import { companies, departments, positions, workLocations } from './org';
import { files } from './platform';

export const EMPLOYMENT_TYPES = [
  'permanent',
  'contract',
  'probation',
  'intern',
  'freelance',
] as const;
export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/** Employment types that may carry a contract end date. */
export const CONTRACT_END_TYPES: readonly EmploymentType[] = ['contract', 'probation', 'intern'];

export const WORK_ARRANGEMENTS = ['office', 'remote', 'hybrid', 'field'] as const;
export type WorkArrangement = (typeof WORK_ARRANGEMENTS)[number];

export const EMPLOYMENT_END_REASONS = [
  'resigned',
  'terminated',
  'contract_ended',
  'retired',
  'other',
] as const;
export type EmploymentEndReason = (typeof EMPLOYMENT_END_REASONS)[number];

export const EMPLOYMENT_STATUSES = ['active', 'ended'] as const;
export type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number];

/**
 * Employments (PPL-01): a user's employee record in one company. A tenant table: forced RLS with
 * the tenant policy and the read-only self policy (ADR 0009), so a user can list their own
 * employments across companies. One active employment per user and company; ended ones stay as
 * history. References inside the company are composite `(company_id, id)` keys.
 */
export const employees = pgTable(
  'employees',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** Entered by HR. Unique per company among active employments. */
    employeeNo: text().notNull(),
    employmentType: text().$type<EmploymentType>().notNull(),
    workArrangement: text().$type<WorkArrangement>().notNull(),
    departmentId: uuid(),
    managerEmployeeId: uuid(),
    /** The default location for attendance. */
    workLocationId: uuid(),
    joinDate: date({ mode: 'string' }).notNull(),
    contractEndDate: date({ mode: 'string' }),
    /** The last working day, set when the employment ends (now or in the future). */
    endDate: date({ mode: 'string' }),
    endReason: text().$type<EmploymentEndReason>(),
    status: text().$type<EmploymentStatus>().notNull().default('active'),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('employees_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('employees_company_user_active_key')
      .on(t.companyId, t.userId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('employees_company_employee_no_active_key')
      .on(t.companyId, t.employeeNo)
      .where(sql`${t.status} = 'active'`),
    index('employees_user_id_idx').on(t.userId),
    index('employees_company_status_idx').on(t.companyId, t.status),
    index('employees_company_department_idx').on(t.companyId, t.departmentId),
    index('employees_company_manager_idx').on(t.companyId, t.managerEmployeeId),
    index('employees_company_work_location_idx').on(t.companyId, t.workLocationId),
    foreignKey({
      name: 'employees_department_fk',
      columns: [t.companyId, t.departmentId],
      foreignColumns: [departments.companyId, departments.id],
    }),
    foreignKey({
      name: 'employees_manager_fk',
      columns: [t.companyId, t.managerEmployeeId],
      foreignColumns: [t.companyId, t.id],
    }),
    foreignKey({
      name: 'employees_work_location_fk',
      columns: [t.companyId, t.workLocationId],
      foreignColumns: [workLocations.companyId, workLocations.id],
    }),
    check('employees_employee_no_length', sql`char_length(${t.employeeNo}) between 1 and 30`),
    check(
      'employees_employment_type',
      sql`${t.employmentType} in ('permanent', 'contract', 'probation', 'intern', 'freelance')`,
    ),
    check(
      'employees_work_arrangement',
      sql`${t.workArrangement} in ('office', 'remote', 'hybrid', 'field')`,
    ),
    check(
      'employees_end_reason',
      sql`${t.endReason} in ('resigned', 'terminated', 'contract_ended', 'retired', 'other')`,
    ),
    check('employees_status', sql`${t.status} in ('active', 'ended')`),
    check('employees_not_own_manager', sql`${t.managerEmployeeId} <> ${t.id}`),
    check(
      'employees_contract_end_date',
      sql`${t.contractEndDate} is null or (${t.employmentType} in ('contract', 'probation', 'intern') and ${t.contractEndDate} >= ${t.joinDate})`,
    ),
    check('employees_end_date', sql`${t.endDate} is null or ${t.endDate} >= ${t.joinDate}`),
    check('employees_end_consistency', sql`(${t.endDate} is null) = (${t.endReason} is null)`),
    check('employees_ended_has_end_date', sql`${t.status} <> 'ended' or ${t.endDate} is not null`),
  ],
);

export type EmployeeRow = typeof employees.$inferSelect;

/**
 * Positions an employee holds (PPL-01): at most one active primary plus any number of concurrent
 * ones. A position is active while its end date is null or in the future. Ending one keeps it as
 * history. A tenant table: forced RLS with the tenant policy.
 */
export const employeePositions = pgTable(
  'employee_positions',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    employeeId: uuid().notNull(),
    positionId: uuid().notNull(),
    isPrimary: boolean().notNull().default(false),
    startDate: date({ mode: 'string' }).notNull(),
    endDate: date({ mode: 'string' }),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id),
  },
  (t) => [
    unique('employee_positions_company_id_id_key').on(t.companyId, t.id),
    foreignKey({
      name: 'employee_positions_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    foreignKey({
      name: 'employee_positions_position_fk',
      columns: [t.companyId, t.positionId],
      foreignColumns: [positions.companyId, positions.id],
    }),
    uniqueIndex('employee_positions_open_primary_key')
      .on(t.employeeId)
      .where(sql`${t.isPrimary} and ${t.endDate} is null`),
    index('employee_positions_company_employee_idx').on(t.companyId, t.employeeId),
    index('employee_positions_company_position_idx').on(t.companyId, t.positionId),
    check('employee_positions_dates', sql`${t.endDate} is null or ${t.endDate} >= ${t.startDate}`),
  ],
);

export type EmployeePositionRow = typeof employeePositions.$inferSelect;

export const EMPLOYEE_IMPORT_STATUSES = [
  'validating',
  'validated',
  'importing',
  'completed',
  'failed',
  'cancelled',
] as const;
export type EmployeeImportStatus = (typeof EMPLOYEE_IMPORT_STATUSES)[number];

export const EMPLOYEE_IMPORT_FORMATS = ['xlsx', 'csv'] as const;

/** Why a whole import failed (PPL-04). */
export const EMPLOYEE_IMPORT_ERROR_CODES = [
  'IMPORT_FILE_INVALID',
  'IMPORT_MISSING_COLUMNS',
  'IMPORT_EMPTY',
  'IMPORT_TOO_MANY_ROWS',
  'IMPORT_FAILED',
  'IMPORT_STALLED',
] as const;
export type EmployeeImportErrorCode = (typeof EMPLOYEE_IMPORT_ERROR_CODES)[number];
export type EmployeeImportFormat = (typeof EMPLOYEE_IMPORT_FORMATS)[number];

/**
 * Bulk employee imports (PPL-04): one uploaded spreadsheet, validated and then committed by
 * background jobs. A tenant table with forced RLS (`tenant_isolation`). A company runs at most one
 * import at a time (`validating` or `importing`, partial unique index). Imports and their rows are
 * deleted after 30 days by the daily cleanup.
 */
export const employeeImports = pgTable(
  'employee_imports',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    /** The `import` file (PLT-02) of the same company. */
    fileId: uuid()
      .notNull()
      .references(() => files.id),
    format: text().$type<EmployeeImportFormat>().notNull(),
    status: text().$type<EmployeeImportStatus>().notNull().default('validating'),
    /** The file's header row as written, for the error report. */
    headers: jsonb().$type<string[]>(),
    totalRows: integer().notNull().default(0),
    validRows: integer().notNull().default(0),
    invalidRows: integer().notNull().default(0),
    /** Valid rows whose email already has an account ("akun terhubung"). */
    linkedRows: integer().notNull().default(0),
    createdRows: integer().notNull().default(0),
    skippedRows: integer().notNull().default(0),
    /** Progress of the running job: rows validated, or rows imported. */
    processedRows: integer().notNull().default(0),
    sendInvitations: boolean().notNull().default(false),
    invitedRows: integer().notNull().default(0),
    /** Why the whole file failed (`IMPORT_MISSING_COLUMNS`, ...), with details such as the columns. */
    errorCode: text().$type<EmployeeImportErrorCode>(),
    errorDetail: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamptz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id),
    updatedAt: timestamptz().notNull().defaultNow(),
    confirmedAt: timestamptz(),
    confirmedBy: uuid().references(() => users.id),
    completedAt: timestamptz(),
  },
  (t) => [
    unique('employee_imports_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('employee_imports_file_id_key').on(t.fileId),
    uniqueIndex('employee_imports_company_running_key')
      .on(t.companyId)
      .where(sql`${t.status} in ('validating', 'importing')`),
    index('employee_imports_company_created_idx').on(t.companyId, t.createdAt.desc(), t.id.desc()),
    check(
      'employee_imports_status',
      sql`${t.status} in ('validating', 'validated', 'importing', 'completed', 'failed', 'cancelled')`,
    ),
    check('employee_imports_format', sql`${t.format} in ('xlsx', 'csv')`),
    check(
      'employee_imports_counts',
      sql`${t.totalRows} >= 0 and ${t.validRows} >= 0 and ${t.invalidRows} >= 0 and ${t.linkedRows} >= 0 and ${t.createdRows} >= 0 and ${t.skippedRows} >= 0 and ${t.processedRows} >= 0 and ${t.invitedRows} >= 0`,
    ),
  ],
);

export type EmployeeImportRow = typeof employeeImports.$inferSelect;

export const EMPLOYEE_IMPORT_ROW_STATUSES = ['valid', 'invalid', 'created', 'skipped'] as const;
export type EmployeeImportRowStatus = (typeof EMPLOYEE_IMPORT_ROW_STATUSES)[number];

/** The import columns (PPL-04), in template order. The keys are also the template's header row. */
export const IMPORT_COLUMNS = [
  'email',
  'nama_lengkap',
  'telepon',
  'nomor_pegawai',
  'jenis_kepegawaian',
  'pengaturan_kerja',
  'kode_departemen',
  'kode_jabatan',
  'nomor_pegawai_atasan',
  'kode_lokasi',
  'tanggal_bergabung',
  'tanggal_akhir_kontrak',
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

/** Every `{ field, code }` code a row can get (PPL-04). The web translates them. */
export const IMPORT_ROW_ERROR_CODES = [
  'required',
  'invalid_email',
  'invalid_length',
  'invalid_phone',
  'invalid_value',
  'invalid_date',
  'duplicate_in_file',
  'already_active',
  'employee_no_taken',
  'department_not_found',
  'department_archived',
  'position_not_found',
  'position_archived',
  'location_not_found',
  'location_archived',
  'manager_not_found',
  'manager_invalid',
  'manager_cycle',
  'contract_end_date_invalid',
  'manager_not_set',
  'not_imported',
] as const;
export type ImportRowErrorCode = (typeof IMPORT_ROW_ERROR_CODES)[number];

/** One `{ field, code }` problem of an import row (PPL-04). The web translates the code. */
export interface ImportRowError {
  readonly field: ImportColumn;
  readonly code: ImportRowErrorCode;
}

/** What an import row holds: the cells as written and the normalized values. */
export interface ImportRowData {
  /** The cells in the order of `employee_imports.headers`, as text. */
  readonly cells: string[];
  /** The values of the known columns after normalization (codes, not IDs). */
  readonly values: Record<string, string | null>;
}

/**
 * The rows of an employee import (PPL-04). A tenant table with forced RLS (`tenant_isolation`);
 * composite foreign keys to the import and to the created employee.
 */
export const employeeImportRows = pgTable(
  'employee_import_rows',
  {
    id: uuid().primaryKey().default(sql`uuidv7()`),
    companyId: uuid()
      .notNull()
      .references(() => companies.id),
    importId: uuid().notNull(),
    /** The spreadsheet row number (the header is row 1). */
    rowNo: integer().notNull(),
    data: jsonb().$type<ImportRowData>().notNull(),
    errors: jsonb().$type<ImportRowError[]>().notNull().default(sql`'[]'::jsonb`),
    status: text().$type<EmployeeImportRowStatus>().notNull(),
    /** The email already had an account, which is linked (PPL-01). */
    linkedAccount: boolean().notNull().default(false),
    employeeId: uuid(),
  },
  (t) => [
    unique('employee_import_rows_company_id_id_key').on(t.companyId, t.id),
    uniqueIndex('employee_import_rows_import_row_key').on(t.companyId, t.importId, t.rowNo),
    index('employee_import_rows_import_status_idx').on(t.companyId, t.importId, t.status, t.rowNo),
    foreignKey({
      name: 'employee_import_rows_import_fk',
      columns: [t.companyId, t.importId],
      foreignColumns: [employeeImports.companyId, employeeImports.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'employee_import_rows_employee_fk',
      columns: [t.companyId, t.employeeId],
      foreignColumns: [employees.companyId, employees.id],
    }),
    check('employee_import_rows_row_no', sql`${t.rowNo} >= 2`),
    check(
      'employee_import_rows_status',
      sql`${t.status} in ('valid', 'invalid', 'created', 'skipped')`,
    ),
    check(
      'employee_import_rows_employee',
      sql`(${t.status} = 'created') = (${t.employeeId} is not null)`,
    ),
  ],
);

export type EmployeeImportRowRecord = typeof employeeImportRows.$inferSelect;

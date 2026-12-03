import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import {
  type EmployeeImportErrorCode,
  type EmployeeImportRow,
  type EmploymentType,
  employeeImportRows,
  employeeImports,
  employees,
  type ImportRowError,
  type WorkArrangement,
} from '../../db/schema';
import { InvitationsService } from '../../iam/invitations/invitations.service';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { DepartmentsService } from '../../org/departments/departments.service';
import { PositionsService } from '../../org/positions/positions.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { AuditService } from '../../platform/audit/audit.service';
import { FilesService } from '../../platform/storage/files.service';
import { ObjectStorage } from '../../platform/storage/object-storage';
import { EmployeesService } from '../employees/employees.service';
import { MAX_IMPORT_ROWS, mapHeaders } from './import-columns';
import {
  checkRows,
  type ImportLookups,
  type ImportValues,
  isEmptyRow,
  normalizeRow,
} from './import-validation';
import { IMPORT_RETENTION_MS } from './imports.queue';
import { readSpreadsheet, SpreadsheetUnreadableError } from './spreadsheet-reader';

/** Rows are written in chunks of this size, each in its own transaction (progress for the web). */
const CHUNK = 200;
/** Invitations are sent at most this many per call (IAM-03). */
const INVITE_BATCH = 100;

/** Problem codes of the PPL-01 service, as `{ field, code }` row errors (PPL-04 commit). */
const PROBLEM_TO_ROW_ERROR: Readonly<Record<string, ImportRowError>> = {
  EMPLOYEE_ALREADY_ACTIVE: { field: 'email', code: 'already_active' },
  EMPLOYEE_NO_TAKEN: { field: 'nomor_pegawai', code: 'employee_no_taken' },
  DEPARTMENT_NOT_FOUND: { field: 'kode_departemen', code: 'department_not_found' },
  DEPARTMENT_ARCHIVED: { field: 'kode_departemen', code: 'department_archived' },
  POSITION_NOT_FOUND: { field: 'kode_jabatan', code: 'position_not_found' },
  POSITION_ARCHIVED: { field: 'kode_jabatan', code: 'position_archived' },
  WORK_LOCATION_NOT_FOUND: { field: 'kode_lokasi', code: 'location_not_found' },
  WORK_LOCATION_ARCHIVED: { field: 'kode_lokasi', code: 'location_archived' },
  MANAGER_INVALID: { field: 'nomor_pegawai_atasan', code: 'manager_invalid' },
  MANAGER_CYCLE: { field: 'nomor_pegawai_atasan', code: 'manager_cycle' },
  CONTRACT_END_DATE_INVALID: { field: 'tanggal_akhir_kontrak', code: 'contract_end_date_invalid' },
};

/**
 * The background work of bulk employee imports (PPL-04), in each company's tenant context:
 * validating a file, committing its valid rows (each in its own transaction, re-checked by the
 * PPL-01 service, managers inside the file set in a second pass, then invitations), and the daily
 * cleanup. Spreadsheet content is never logged.
 */
@Injectable()
export class EmployeeImportRunner {
  private readonly logger = new Logger(EmployeeImportRunner.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly storage: ObjectStorage,
    private readonly files: FilesService,
    private readonly employeesService: EmployeesService,
    private readonly users: UsersService,
    private readonly departments: DepartmentsService,
    private readonly positions: PositionsService,
    private readonly locations: WorkLocationsService,
    private readonly invitations: InvitationsService,
    private readonly companies: CompaniesService,
  ) {}

  /** `people.import.validate`: reads the file and stores every row with its errors. */
  async validate(
    companyId: string,
    importId: string,
    progress: (fraction: number) => Promise<void> = async () => undefined,
  ): Promise<void> {
    const imported = await this.load(companyId, importId);
    if (imported === undefined) {
      // The request that queued the job may not have committed yet: retry.
      throw new ImportNotReadyError(importId);
    }
    if (imported.status !== 'validating') {
      return;
    }
    try {
      // A retry starts over.
      await this.db.withTenant(companyId, (tx) =>
        tx
          .delete(employeeImportRows)
          .where(
            and(
              eq(employeeImportRows.companyId, companyId),
              eq(employeeImportRows.importId, importId),
            ),
          ),
      );
      const file = await this.files.findInCompany(companyId, imported.fileId);
      const object = file === undefined ? null : await this.storage.read(file.storageKey);
      if (object === null) {
        return await this.fail(companyId, importId, 'IMPORT_FILE_INVALID');
      }
      const sheet = await readSpreadsheet(object.body, imported.format);
      const { indexOf, missing } = mapHeaders(sheet.headers);
      if (missing.length > 0) {
        return await this.fail(companyId, importId, 'IMPORT_MISSING_COLUMNS', {
          missingColumns: missing,
        });
      }
      const data = sheet.rows.filter((row) => !isEmptyRow(row.cells));
      if (data.length === 0) {
        return await this.fail(companyId, importId, 'IMPORT_EMPTY');
      }
      if (data.length > MAX_IMPORT_ROWS) {
        return await this.fail(companyId, importId, 'IMPORT_TOO_MANY_ROWS', {
          maxRows: MAX_IMPORT_ROWS,
          rows: data.length,
        });
      }
      const normalized = data.map((row) => normalizeRow(row.rowNo, row.cells, indexOf));
      const checked = checkRows(normalized, await this.lookups(companyId, normalized));

      for (let start = 0; start < checked.length; start += CHUNK) {
        const chunk = checked.slice(start, start + CHUNK);
        const stillValidating = await this.db.withTenant(companyId, async (tx) => {
          const current = await this.lockImport(companyId, importId);
          if (current?.status !== 'validating') {
            return false;
          }
          await tx.insert(employeeImportRows).values(
            chunk.map((row) => ({
              companyId,
              importId,
              rowNo: row.rowNo,
              data: { cells: row.cells, values: row.values },
              errors: row.errors,
              status: row.status,
              linkedAccount: row.linkedAccount,
            })),
          );
          await tx
            .update(employeeImports)
            .set({ processedRows: start + chunk.length, updatedAt: new Date() })
            .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
          return true;
        });
        if (!stillValidating) {
          return;
        }
        await progress((start + chunk.length) / checked.length);
      }

      const valid = checked.filter((row) => row.status === 'valid');
      await this.db.withTenant(companyId, async (tx) => {
        const current = await this.lockImport(companyId, importId);
        if (current?.status !== 'validating') {
          return;
        }
        await tx
          .update(employeeImports)
          .set({
            status: 'validated',
            headers: sheet.headers,
            totalRows: checked.length,
            validRows: valid.length,
            invalidRows: checked.length - valid.length,
            linkedRows: valid.filter((row) => row.linkedAccount).length,
            updatedAt: new Date(),
          })
          .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
        await this.audit.record({
          entityType: 'employee_import',
          entityId: importId,
          action: 'validate',
          companyId,
          changes: { status: { from: 'validating', to: 'validated' } },
          metadata: {
            totalRows: checked.length,
            validRows: valid.length,
            linkedRows: valid.filter((row) => row.linkedAccount).length,
          },
        });
      });
    } catch (error) {
      if (error instanceof SpreadsheetUnreadableError) {
        this.logger.warn(`Import ${importId}: the file cannot be read (${error.message})`);
        return this.fail(companyId, importId, 'IMPORT_FILE_INVALID');
      }
      await this.fail(companyId, importId, 'IMPORT_FAILED');
      throw error;
    }
  }

  /**
   * `people.import.commit`: creates each valid row as in PPL-01, in its own transaction (a row
   * that became invalid is skipped with its error), sets managers that are rows of the file in a
   * second pass, then invites the new accounts when asked. Resumable: only rows still `valid` are
   * created.
   */
  async commit(
    companyId: string,
    importId: string,
    progress: (fraction: number) => Promise<void> = async () => undefined,
  ): Promise<void> {
    const imported = await this.load(companyId, importId);
    if (imported === undefined || imported.status === 'validated') {
      // The confirming request may not have committed yet: retry.
      throw new ImportNotReadyError(importId);
    }
    if (imported.status !== 'importing') {
      return;
    }
    const all = await this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(employeeImportRows)
        .where(
          and(
            eq(employeeImportRows.companyId, companyId),
            eq(employeeImportRows.importId, importId),
          ),
        )
        .orderBy(asc(employeeImportRows.rowNo)),
    );
    const inFileNumbers = new Set(
      all
        .filter((row) => row.status === 'valid' || row.status === 'created')
        .map((row) => row.data.values.nomor_pegawai)
        .filter((value): value is string => value !== null && value !== undefined),
    );
    const pending = all.filter((row) => row.status === 'valid');
    const metadata = { importId };
    const codes = await this.codeIds(companyId);

    for (const [index, row] of pending.entries()) {
      const values = row.data.values as ImportValues;
      const managerNo = values.nomor_pegawai_atasan;
      try {
        await this.db.withTenant(companyId, async (tx) => {
          // Stop when the import was failed meanwhile (for example as stalled).
          if ((await this.lockImport(companyId, importId))?.status !== 'importing') {
            throw new ImportStoppedError();
          }
          let managerEmployeeId: string | null = null;
          if (managerNo !== null) {
            managerEmployeeId = (await this.activeIdByNumber(companyId, managerNo)) ?? null;
            if (managerEmployeeId === null && !inFileNumbers.has(managerNo)) {
              throw new RowSkipped({ field: 'nomor_pegawai_atasan', code: 'manager_not_found' });
            }
          }
          const { employee } = await this.employeesService.create(
            companyId,
            toNewEmployee(values, managerEmployeeId, codes),
            { auditMetadata: metadata },
          );
          await tx
            .update(employeeImportRows)
            .set({ status: 'created', employeeId: employee.employee.id })
            .where(
              and(eq(employeeImportRows.companyId, companyId), eq(employeeImportRows.id, row.id)),
            );
          await this.count(companyId, importId, { processedRows: 1, createdRows: 1 });
        });
      } catch (error) {
        if (error instanceof ImportStoppedError) {
          this.logger.warn(`Import ${importId} is no longer importing; stopping`);
          return;
        }
        const rowError = rowErrorOf(error);
        if (rowError === undefined) {
          throw error;
        }
        await this.db.withTenant(companyId, async (tx) => {
          await tx
            .update(employeeImportRows)
            .set({ status: 'skipped', errors: [...row.errors, rowError] })
            .where(
              and(eq(employeeImportRows.companyId, companyId), eq(employeeImportRows.id, row.id)),
            );
          await this.count(companyId, importId, { processedRows: 1, skippedRows: 1 });
        });
      }
      await progress((index + 1) / Math.max(pending.length, 1));
    }

    await this.setInFileManagers(companyId, importId);
    const invited = imported.sendInvitations ? await this.invite(companyId, importId) : 0;

    await this.db.withTenant(companyId, async (tx) => {
      if ((await this.lockImport(companyId, importId))?.status !== 'importing') {
        return;
      }
      const [done] = await tx
        .update(employeeImports)
        .set({
          status: 'completed',
          invitedRows: invited,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)))
        .returning();
      await this.audit.record({
        entityType: 'employee_import',
        entityId: importId,
        action: 'complete',
        companyId,
        changes: { status: { from: 'importing', to: 'completed' } },
        metadata: {
          createdRows: done?.createdRows ?? 0,
          skippedRows: done?.skippedRows ?? 0,
          invitedRows: invited,
        },
      });
    });
  }

  /**
   * The daily cleanup: deletes imports created more than 30 days ago (their rows cascade) and
   * soft-deletes their files, one tenant transaction per company. Needs a job context.
   */
  async cleanup(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - IMPORT_RETENTION_MS);
    let deleted = 0;
    for (const company of await this.companies.all({ activeOnly: false })) {
      deleted += await this.db.withTenant(company.id, async (tx) => {
        const old = await tx
          .delete(employeeImports)
          .where(
            and(eq(employeeImports.companyId, company.id), lt(employeeImports.createdAt, cutoff)),
          )
          .returning({ id: employeeImports.id, fileId: employeeImports.fileId });
        for (const row of old) {
          await this.files.softDelete(row.fileId, 'import_expired');
        }
        if (old.length > 0) {
          await this.audit.record({
            entityType: 'employee_import',
            action: 'purge',
            companyId: company.id,
            metadata: { deleted: old.length, cutoff: cutoff.toISOString() },
          });
        }
        return old.length;
      });
    }
    this.logger.log(`Deleted ${deleted} employee imports older than 30 days`);
    return deleted;
  }

  /** Marks the import failed with a file-level code (and details, such as the missing columns). */
  async fail(
    companyId: string,
    importId: string,
    errorCode: EmployeeImportErrorCode,
    errorDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const current = await this.lockImport(companyId, importId);
      if (current?.status !== 'validating' && current?.status !== 'importing') {
        return;
      }
      await tx
        .update(employeeImports)
        .set({
          status: 'failed',
          errorCode,
          errorDetail: errorDetail ?? null,
          updatedAt: new Date(),
        })
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
      await this.audit.record({
        entityType: 'employee_import',
        entityId: importId,
        action: 'fail',
        companyId,
        changes: { status: { from: current.status, to: 'failed' } },
        metadata: { errorCode, ...errorDetail },
      });
    });
  }

  private async setInFileManagers(companyId: string, importId: string): Promise<void> {
    const created = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({
          row: employeeImportRows,
          managerId: employees.managerEmployeeId,
        })
        .from(employeeImportRows)
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, employeeImportRows.companyId),
            eq(employees.id, employeeImportRows.employeeId),
          ),
        )
        .where(
          and(
            eq(employeeImportRows.companyId, companyId),
            eq(employeeImportRows.importId, importId),
            eq(employeeImportRows.status, 'created'),
          ),
        )
        .orderBy(asc(employeeImportRows.rowNo)),
    );
    for (const { row, managerId } of created) {
      const managerNo = row.data.values.nomor_pegawai_atasan;
      if (
        managerNo === null ||
        managerNo === undefined ||
        managerId !== null ||
        row.employeeId === null
      ) {
        continue;
      }
      const employeeId = row.employeeId;
      try {
        const target = await this.activeIdByNumber(companyId, managerNo);
        if (target === undefined) {
          throw new RowSkipped({ field: 'nomor_pegawai_atasan', code: 'manager_not_set' });
        }
        await this.db.withTenant(companyId, async () => {
          await this.employeesService.update(companyId, employeeId, { managerEmployeeId: target });
          await this.touch(companyId, importId);
        });
      } catch (error) {
        if (rowErrorOf(error) === undefined) {
          throw error;
        }
        await this.db.withTenant(companyId, (tx) =>
          tx
            .update(employeeImportRows)
            .set({
              errors: [...row.errors, { field: 'nomor_pegawai_atasan', code: 'manager_not_set' }],
            })
            .where(
              and(eq(employeeImportRows.companyId, companyId), eq(employeeImportRows.id, row.id)),
            ),
        );
      }
    }
  }

  /** Invites the accounts this import created that still have no password (IAM-03). */
  private async invite(companyId: string, importId: string): Promise<number> {
    const created = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ userId: employees.userId })
        .from(employeeImportRows)
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, employeeImportRows.companyId),
            eq(employees.id, employeeImportRows.employeeId),
          ),
        )
        .where(
          and(
            eq(employeeImportRows.companyId, companyId),
            eq(employeeImportRows.importId, importId),
            eq(employeeImportRows.status, 'created'),
            eq(employeeImportRows.linkedAccount, false),
          ),
        ),
    );
    const withoutPassword: string[] = [];
    for (const { userId } of created) {
      const user = await this.users.findById(userId);
      if (user !== undefined && user.passwordHash === null) {
        withoutPassword.push(userId);
      }
    }
    let sent = 0;
    for (let start = 0; start < withoutPassword.length; start += INVITE_BATCH) {
      const result = await this.invitations.send(
        companyId,
        withoutPassword.slice(start, start + INVITE_BATCH),
      );
      sent += result.sent;
      await this.db.withTenant(companyId, () => this.touch(companyId, importId));
    }
    return sent;
  }

  /** Structure IDs by upper-case code (archived ones too: PPL-01 then refuses them). */
  private async codeIds(companyId: string): Promise<CodeIds> {
    const byCode = (items: readonly { id: string; code: string }[]) =>
      new Map(items.map((item) => [item.code.toUpperCase(), item.id]));
    return {
      departments: byCode(await this.departments.list(companyId, { includeArchived: true })),
      positions: byCode(await this.positions.codes(companyId)),
      locations: byCode(await this.locations.codes(companyId)),
    };
  }

  private async lookups(
    companyId: string,
    rows: readonly { values: ImportValues }[],
  ): Promise<ImportLookups> {
    const emails = rows.map((row) => row.values.email).filter((email) => email !== null);
    const accounts = await this.users.findManyByEmail(emails);
    const activeUsers = await this.db.withTenant(companyId, (tx) =>
      accounts.length === 0
        ? Promise.resolve([])
        : tx
            .select({ userId: employees.userId })
            .from(employees)
            .where(
              and(
                eq(employees.companyId, companyId),
                eq(employees.status, 'active'),
                inArray(
                  employees.userId,
                  accounts.map((account) => account.id),
                ),
              ),
            ),
    );
    const activeIds = new Set(activeUsers.map((row) => row.userId));
    const numbers = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ employeeNo: employees.employeeNo })
        .from(employees)
        .where(and(eq(employees.companyId, companyId), eq(employees.status, 'active'))),
    );
    const byCode = <T extends { code: string; archived: boolean }>(items: readonly T[]) =>
      new Map(items.map((item) => [item.code.toUpperCase(), { archived: item.archived }]));
    return {
      accounts: new Map(
        accounts.map((account) => [
          account.email.toLowerCase(),
          { activeHere: activeIds.has(account.id) },
        ]),
      ),
      activeEmployeeNos: new Set(numbers.map((row) => row.employeeNo)),
      departments: byCode(
        (await this.departments.list(companyId, { includeArchived: true })).map((row) => ({
          code: row.code,
          archived: row.archivedAt !== null,
        })),
      ),
      positions: byCode(await this.positions.codes(companyId)),
      locations: byCode(await this.locations.codes(companyId)),
    };
  }

  private async activeIdByNumber(
    companyId: string,
    employeeNo: string,
  ): Promise<string | undefined> {
    const [row] = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.companyId, companyId),
            eq(employees.employeeNo, employeeNo),
            eq(employees.status, 'active'),
          ),
        ),
    );
    return row?.id;
  }

  /** Records progress (`updated_at`), so a working job is never taken for a stalled one. */
  private async touch(companyId: string, importId: string): Promise<void> {
    await this.db.executor
      .update(employeeImports)
      .set({ updatedAt: new Date() })
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
  }

  private async count(
    companyId: string,
    importId: string,
    by: { processedRows: number; createdRows?: number; skippedRows?: number },
  ): Promise<void> {
    await this.db.executor
      .update(employeeImports)
      .set({
        processedRows: sql`${employeeImports.processedRows} + ${by.processedRows}`,
        createdRows: sql`${employeeImports.createdRows} + ${by.createdRows ?? 0}`,
        skippedRows: sql`${employeeImports.skippedRows} + ${by.skippedRows ?? 0}`,
        updatedAt: new Date(),
      })
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
  }

  private async load(companyId: string, importId: string): Promise<EmployeeImportRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(employeeImports)
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)));
      return row;
    });
  }

  private async lockImport(
    companyId: string,
    importId: string,
  ): Promise<EmployeeImportRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(employeeImports)
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, importId)))
      .for('update');
    return row;
  }
}

interface CodeIds {
  readonly departments: ReadonlyMap<string, string>;
  readonly positions: ReadonlyMap<string, string>;
  readonly locations: ReadonlyMap<string, string>;
}

/** The PPL-01 input of a validated row. Throws {@link RowSkipped} for a code that disappeared. */
function toNewEmployee(values: ImportValues, managerEmployeeId: string | null, codes: CodeIds) {
  const idOf = (
    map: ReadonlyMap<string, string>,
    code: string | null,
    error: ImportRowError,
  ): string | null => {
    if (code === null) {
      return null;
    }
    const id = map.get(code);
    if (id === undefined) {
      throw new RowSkipped(error);
    }
    return id;
  };
  const positionId = idOf(codes.positions, values.kode_jabatan, {
    field: 'kode_jabatan',
    code: 'position_not_found',
  });
  return {
    email: values.email ?? '',
    fullName: values.nama_lengkap ?? '',
    phone: values.telepon,
    employeeNo: values.nomor_pegawai ?? '',
    employmentType: values.jenis_kepegawaian as EmploymentType,
    workArrangement: values.pengaturan_kerja as WorkArrangement,
    departmentId: idOf(codes.departments, values.kode_departemen, {
      field: 'kode_departemen',
      code: 'department_not_found',
    }),
    managerEmployeeId,
    workLocationId: idOf(codes.locations, values.kode_lokasi, {
      field: 'kode_lokasi',
      code: 'location_not_found',
    }),
    joinDate: values.tanggal_bergabung ?? '',
    contractEndDate: values.tanggal_akhir_kontrak,
    positions: positionId === null ? [] : [{ positionId, isPrimary: true }],
  };
}

/**
 * The import is not visible yet, or not in the state its job expects: the request that queued the
 * job commits its transaction after queueing (so a queue failure rolls it back). BullMQ retries.
 */
export class ImportNotReadyError extends Error {
  override readonly name = 'ImportNotReadyError';

  constructor(importId: string) {
    super(`Import ${importId} is not ready yet`);
  }
}

/** The import left `importing` while its commit ran (failed as stalled): the job stops. */
class ImportStoppedError extends Error {
  override readonly name = 'ImportStoppedError';
}

/** A row cannot be imported; carries its row error. */
class RowSkipped extends Error {
  constructor(readonly rowError: ImportRowError) {
    super(`Row skipped: ${rowError.field} ${rowError.code}`);
  }
}

/** The row error of an expected failure (a skipped row or a PPL-01 problem), else `undefined`. */
function rowErrorOf(error: unknown): ImportRowError | undefined {
  if (error instanceof RowSkipped) {
    return error.rowError;
  }
  if (error instanceof ProblemException) {
    return PROBLEM_TO_ROW_ERROR[error.problem.code] ?? { field: 'email', code: 'not_imported' };
  }
  return undefined;
}

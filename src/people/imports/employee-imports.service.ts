import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { currentUserId, runWithContext, systemContext } from '../../common/context/request-context';
import { toCsv } from '../../common/export/csv-writer';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type EmployeeImportFormat,
  type EmployeeImportRow,
  type EmployeeImportRowRecord,
  type EmployeeImportRowStatus,
  employeeImportRows,
  employeeImports,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { DepartmentsService } from '../../org/departments/departments.service';
import { PositionsService } from '../../org/positions/positions.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { CSV_MIME_TYPE, XLSX_MIME_TYPE } from '../../platform/storage/file-purposes';
import { FilesService } from '../../platform/storage/files.service';
import { describeRowErrors } from './import-messages';
import { csvTemplate, type TemplateCodes, xlsxTemplate } from './import-template';
import { IMPORT_JOB_OPTIONS, IMPORTS_QUEUE, ImportJob, type ImportJobData } from './imports.queue';

/** Arbitrary constant: with the company's hash, the advisory lock that serializes imports. */
const IMPORT_LOCK_CLASS = 47_312_021;

/**
 * A running import whose job has made no progress (`updated_at`) for this long is stalled: it is
 * failed with `IMPORT_STALLED` when the company starts a new import or the import is read.
 */
export const STALLED_AFTER_MS = 30 * 60_000;

/** Whether an import's job has stopped making progress. */
export function isStalled(
  row: Pick<EmployeeImportRow, 'status' | 'updatedAt'>,
  now: Date = new Date(),
): boolean {
  return (
    (row.status === 'validating' || row.status === 'importing') &&
    now.getTime() - row.updatedAt.getTime() > STALLED_AFTER_MS
  );
}

const createdAtText = sql<string>`to_char(${employeeImports.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The HTTP side of bulk employee imports (PPL-04), in the request's tenant transaction: start an
 * import from an uploaded file, confirm or cancel it, read it and its rows, the error report and
 * the template. The work itself runs in the worker (`EmployeeImportRunner`).
 */
@Injectable()
export class EmployeeImportsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly departments: DepartmentsService,
    private readonly positions: PositionsService,
    private readonly locations: WorkLocationsService,
    private readonly users: UsersService,
    @InjectQueue(IMPORTS_QUEUE) private readonly queue: Queue<ImportJobData>,
  ) {}

  /**
   * Starts validating an uploaded `import` file of the company. `409 IMPORT_IN_PROGRESS` while
   * another import is validating or importing; an older validated (unconfirmed) import is
   * cancelled. The job is queued last, so a queue failure rolls the import back.
   */
  async start(companyId: string, fileId: string): Promise<EmployeeImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockCompany(tx, companyId);
      const file = await this.files.findUsable(fileId, 'import');
      const [used] = await tx
        .select({ id: employeeImports.id })
        .from(employeeImports)
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.fileId, fileId)));
      if (file === undefined || file.companyId !== companyId || used !== undefined) {
        throw fieldProblem('FILE_NOT_FOUND', 'fileId', 'No such unused import file here.');
      }
      const open = await tx
        .select()
        .from(employeeImports)
        .where(
          and(
            eq(employeeImports.companyId, companyId),
            inArray(employeeImports.status, ['validating', 'validated', 'importing']),
          ),
        )
        .for('update');
      const now = new Date();
      for (const row of open.filter((item) => isStalled(item, now))) {
        await this.failStalled(tx, companyId, row);
      }
      if (
        open.some(
          (row) =>
            !isStalled(row, now) && (row.status === 'validating' || row.status === 'importing'),
        )
      ) {
        throw conflictProblem(
          'IMPORT_IN_PROGRESS',
          'Another import of this company is still running. Wait for it to finish.',
        );
      }
      for (const older of open.filter((row) => row.status === 'validated')) {
        await this.setCancelled(tx, companyId, older, 'superseded');
      }
      const format: EmployeeImportFormat = file.mimeType === XLSX_MIME_TYPE ? 'xlsx' : 'csv';
      const [row] = await tx
        .insert(employeeImports)
        .values({ companyId, fileId, format, status: 'validating', createdBy: currentUserId() })
        .returning();
      if (row === undefined) {
        throw new Error('insert into employee_imports returned nothing');
      }
      await this.audit.record({
        entityType: 'employee_import',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues({ fileId, format, status: row.status }),
      });
      await this.queue.add(ImportJob.Validate, { companyId, importId: row.id }, IMPORT_JOB_OPTIONS);
      return row;
    });
  }

  /**
   * Starts importing the valid rows of a validated import. `409 IMPORT_NOT_VALIDATED` in any other
   * state, `409 IMPORT_NO_VALID_ROWS` when every row is invalid.
   */
  async confirm(
    companyId: string,
    id: string,
    sendInvitations: boolean,
  ): Promise<EmployeeImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockCompany(tx, companyId);
      const before = await this.lock(tx, companyId, id);
      if (before.status !== 'validated') {
        throw conflictProblem('IMPORT_NOT_VALIDATED', 'Only a validated import can be confirmed.', {
          status: before.status,
        });
      }
      if (before.validRows === 0) {
        throw conflictProblem('IMPORT_NO_VALID_ROWS', 'The file has no valid row to import.');
      }
      const now = new Date();
      const [after] = await tx
        .update(employeeImports)
        .set({
          status: 'importing',
          sendInvitations,
          processedRows: 0,
          confirmedAt: now,
          confirmedBy: currentUserId(),
          updatedAt: now,
        })
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, id)))
        .returning();
      if (after === undefined) {
        throw new Error('update of employee_imports returned nothing');
      }
      await this.audit.record({
        entityType: 'employee_import',
        entityId: id,
        action: 'confirm',
        companyId,
        changes: { status: { from: 'validated', to: 'importing' } },
        metadata: { sendInvitations, validRows: before.validRows },
      });
      await this.queue.add(ImportJob.Commit, { companyId, importId: id }, IMPORT_JOB_OPTIONS);
      return after;
    });
  }

  /** Cancels an import before it is confirmed. `409 IMPORT_NOT_CANCELLABLE` afterwards. */
  async cancel(companyId: string, id: string): Promise<EmployeeImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.status !== 'validating' && before.status !== 'validated') {
        throw conflictProblem(
          'IMPORT_NOT_CANCELLABLE',
          'Only an import that is not confirmed yet can be cancelled.',
          { status: before.status },
        );
      }
      return this.setCancelled(tx, companyId, before, 'cancelled_by_user');
    });
  }

  /** The import, or `404`. A stalled running import is failed first (`IMPORT_STALLED`). */
  async get(companyId: string, id: string): Promise<EmployeeImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(employeeImports)
        .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, id)));
      if (row === undefined) {
        throw notFound();
      }
      if (!isStalled(row)) {
        return row;
      }
      const locked = await this.lock(tx, companyId, id);
      return isStalled(locked) ? this.failStalled(tx, companyId, locked) : locked;
    });
  }

  /** The company's imports, newest first. */
  async list(
    companyId: string,
    query: { limit: number; cursor?: string | undefined },
  ): Promise<{ data: EmployeeImportRow[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ row: employeeImports, createdAtText })
        .from(employeeImports)
        .where(
          and(
            eq(employeeImports.companyId, companyId),
            after === undefined
              ? undefined
              : sql`(${employeeImports.createdAt}, ${employeeImports.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(desc(employeeImports.createdAt), desc(employeeImports.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        data: page.map((item) => item.row),
        nextCursor:
          rows.length > query.limit && last !== undefined
            ? encodeCursor([last.createdAtText, last.row.id])
            : null,
      };
    });
  }

  /** The rows of an import in file order, optionally of one status. */
  async rows(
    companyId: string,
    id: string,
    query: { status?: EmployeeImportRowStatus | undefined; limit: number; cursor?: string },
  ): Promise<{ data: EmployeeImportRowRecord[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    const afterRow = after === undefined ? undefined : Number.parseInt(after, 10);
    return this.db.withTenant(companyId, async (tx) => {
      await this.get(companyId, id);
      const rows = await tx
        .select()
        .from(employeeImportRows)
        .where(
          and(
            eq(employeeImportRows.companyId, companyId),
            eq(employeeImportRows.importId, id),
            query.status === undefined ? undefined : eq(employeeImportRows.status, query.status),
            afterRow === undefined || Number.isNaN(afterRow)
              ? undefined
              : gt(employeeImportRows.rowNo, afterRow),
          ),
        )
        .orderBy(asc(employeeImportRows.rowNo))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        data: page,
        nextCursor:
          rows.length > query.limit && last !== undefined
            ? encodeCursor([String(last.rowNo)])
            : null,
      };
    });
  }

  /**
   * The error report (PPL-04): a UTF-8 CSV with a BOM, the original columns plus `kesalahan`, for
   * the invalid and skipped rows and any row with a problem. Errors are written as
   * `field: code` pairs; formula-like cells are neutralized.
   */
  async errorReport(companyId: string, id: string): Promise<{ csv: string; fileName: string }> {
    return this.db.withTenant(companyId, async (tx) => {
      const imported = await this.get(companyId, id);
      const rows = await tx
        .select()
        .from(employeeImportRows)
        .where(
          and(
            eq(employeeImportRows.companyId, companyId),
            eq(employeeImportRows.importId, id),
            or(
              inArray(employeeImportRows.status, ['invalid', 'skipped']),
              sql`jsonb_array_length(${employeeImportRows.errors}) > 0`,
            ),
          ),
        )
        .orderBy(asc(employeeImportRows.rowNo));
      const headers = imported.headers ?? [];
      // HR reads the report in a spreadsheet: write it in their language (PPL-04).
      const userId = currentUserId();
      const locale =
        (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
      const csv = toCsv([
        [...headers, 'kesalahan'],
        ...rows.map((row) => [
          ...headers.map((_, index) => row.data.cells[index] ?? ''),
          describeRowErrors(row.errors, locale),
        ]),
      ]);
      return {
        csv,
        fileName: `kesalahan-impor-${imported.createdAt.toISOString().slice(0, 10)}.csv`,
      };
    });
  }

  /** The template for the company: XLSX with the "Petunjuk" sheet, or CSV. */
  async template(
    companyId: string,
    format: EmployeeImportFormat,
  ): Promise<{ body: Buffer; contentType: string; fileName: string }> {
    const codes: TemplateCodes = {
      departments: (await this.departments.list(companyId)).map((row) => ({
        code: row.code,
        name: row.name,
      })),
      positions: (await this.positions.codes(companyId))
        .filter((row) => !row.archived)
        .map((row) => ({ code: row.code, title: row.title })),
      locations: (await this.locations.codes(companyId))
        .filter((row) => !row.archived)
        .map((row) => ({ code: row.code, name: row.name })),
    };
    return format === 'xlsx'
      ? {
          body: await xlsxTemplate(codes),
          contentType: XLSX_MIME_TYPE,
          fileName: 'templat-impor-pegawai.xlsx',
        }
      : {
          body: Buffer.from(csvTemplate(codes), 'utf8'),
          contentType: `${CSV_MIME_TYPE}; charset=utf-8`,
          fileName: 'templat-impor-pegawai.csv',
        };
  }

  private async setCancelled(
    tx: Transaction,
    companyId: string,
    before: EmployeeImportRow,
    reason: string,
  ): Promise<EmployeeImportRow> {
    const [after] = await tx
      .update(employeeImports)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, before.id)))
      .returning();
    if (after === undefined) {
      throw new Error('update of employee_imports returned nothing');
    }
    await this.audit.record({
      entityType: 'employee_import',
      entityId: before.id,
      action: 'cancel',
      companyId,
      changes: { status: { from: before.status, to: 'cancelled' } },
      metadata: { reason },
    });
    return after;
  }

  /**
   * Fails a running import whose job stopped making progress, audited as `employee_import · fail`
   * by the system (nobody chose to fail it).
   */
  private async failStalled(
    tx: Transaction,
    companyId: string,
    before: EmployeeImportRow,
  ): Promise<EmployeeImportRow> {
    const [after] = await tx
      .update(employeeImports)
      .set({ status: 'failed', errorCode: 'IMPORT_STALLED', updatedAt: new Date() })
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, before.id)))
      .returning();
    if (after === undefined) {
      throw new Error('update of employee_imports returned nothing');
    }
    await runWithContext(systemContext('people.import.stalled'), () =>
      this.audit.record({
        entityType: 'employee_import',
        entityId: before.id,
        action: 'fail',
        companyId,
        changes: { status: { from: before.status, to: 'failed' } },
        metadata: {
          errorCode: 'IMPORT_STALLED',
          lastProgressAt: before.updatedAt.toISOString(),
          processedRows: before.processedRows,
        },
      }),
    );
    return after;
  }

  private async lockCompany(tx: Transaction, companyId: string): Promise<void> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${IMPORT_LOCK_CLASS}, hashtext(${companyId}))`,
    );
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<EmployeeImportRow> {
    const [row] = await tx
      .select()
      .from(employeeImports)
      .where(and(eq(employeeImports.companyId, companyId), eq(employeeImports.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }
}

function notFound() {
  return notFoundProblem('No such import in this company.');
}

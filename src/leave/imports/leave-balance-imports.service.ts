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
  type LeaveBalanceImportFormat,
  type LeaveBalanceImportRow,
  type LeaveBalanceImportRowRecord,
  type LeaveBalanceImportRowStatus,
  leaveBalanceImportRows,
  leaveBalanceImports,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { CSV_MIME_TYPE, XLSX_MIME_TYPE } from '../../platform/storage/file-purposes';
import { FilesService } from '../../platform/storage/files.service';
import { LEAVE_JOB_OPTIONS, LEAVE_QUEUE } from '../jobs/leave-jobs';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { LeaveTypesService } from '../types/leave-types.service';
import { describeBalanceRowErrors } from './balance-import-messages';
import { csvBalanceTemplate, xlsxBalanceTemplate } from './balance-import-template';
import {
  BALANCE_IMPORT_STALLED_AFTER_MS,
  LeaveImportJob,
  type LeaveImportJobData,
} from './leave-import-jobs';

/** Arbitrary constant: with the company's hash, the advisory lock that serializes imports. */
const IMPORT_LOCK_CLASS = 47_312_082;

/** Whether an import's job has stopped making progress. */
export function isBalanceImportStalled(
  row: Pick<LeaveBalanceImportRow, 'status' | 'updatedAt'>,
  now: Date = new Date(),
): boolean {
  return (
    (row.status === 'validating' || row.status === 'importing') &&
    now.getTime() - row.updatedAt.getTime() > BALANCE_IMPORT_STALLED_AFTER_MS
  );
}

const createdAtText = sql<string>`to_char(${leaveBalanceImports.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The HTTP side of opening-balance imports (LEV-08, the PPL-04 steps), in the request's tenant
 * transaction: start an import from an uploaded `import` file, confirm or cancel it, read it and its
 * rows, the error report and the template. The jobs run on the `leave` queue
 * (`LeaveBalanceImportRunner`); each is queued as the last step of its request's transaction, so a
 * queue failure rolls the request back, and the job retries until the request has committed.
 */
@Injectable()
export class LeaveBalanceImportsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly users: UsersService,
    private readonly settings: LeaveSettingsService,
    private readonly types: LeaveTypesService,
    @InjectQueue(LEAVE_QUEUE) private readonly queue: Queue,
  ) {}

  /**
   * Starts validating an uploaded file. `409 IMPORT_IN_PROGRESS` while another import is validating
   * or importing; an older validated (unconfirmed) import is cancelled.
   */
  async start(companyId: string, fileId: string): Promise<LeaveBalanceImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.lockCompany(tx, companyId);
      const file = await this.files.findUsable(fileId, 'import');
      const [used] = await tx
        .select({ id: leaveBalanceImports.id })
        .from(leaveBalanceImports)
        .where(
          and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.fileId, fileId)),
        );
      if (file === undefined || file.companyId !== companyId || used !== undefined) {
        throw fieldProblem('FILE_NOT_FOUND', 'fileId', 'No such unused import file here.');
      }
      const open = await tx
        .select()
        .from(leaveBalanceImports)
        .where(
          and(
            eq(leaveBalanceImports.companyId, companyId),
            inArray(leaveBalanceImports.status, ['validating', 'validated', 'importing']),
          ),
        )
        .for('update');
      const now = new Date();
      for (const row of open.filter((item) => isBalanceImportStalled(item, now))) {
        await this.failStalled(tx, companyId, row);
      }
      if (
        open.some(
          (row) =>
            !isBalanceImportStalled(row, now) &&
            (row.status === 'validating' || row.status === 'importing'),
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
      const format: LeaveBalanceImportFormat = file.mimeType === XLSX_MIME_TYPE ? 'xlsx' : 'csv';
      const [row] = await tx
        .insert(leaveBalanceImports)
        .values({ companyId, fileId, format, status: 'validating', createdBy: currentUserId() })
        .returning();
      if (row === undefined) {
        throw new Error('insert into leave_balance_imports returned nothing');
      }
      await this.audit.record({
        entityType: 'leave_balance_import',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues({ fileId, format, status: row.status }),
      });
      await this.enqueue(LeaveImportJob.Validate, { companyId, importId: row.id });
      return row;
    });
  }

  /**
   * Starts writing the valid rows. `409 IMPORT_NOT_VALIDATED` in any other state,
   * `409 IMPORT_NO_VALID_ROWS` when every row is invalid.
   */
  async confirm(companyId: string, id: string): Promise<LeaveBalanceImportRow> {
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
        .update(leaveBalanceImports)
        .set({
          status: 'importing',
          processedRows: 0,
          confirmedAt: now,
          confirmedBy: currentUserId(),
          updatedAt: now,
        })
        .where(and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, id)))
        .returning();
      if (after === undefined) {
        throw new Error('update of leave_balance_imports returned nothing');
      }
      await this.audit.record({
        entityType: 'leave_balance_import',
        entityId: id,
        action: 'confirm',
        companyId,
        changes: { status: { from: 'validated', to: 'importing' } },
        metadata: { validRows: before.validRows },
      });
      await this.enqueue(LeaveImportJob.Commit, { companyId, importId: id });
      return after;
    });
  }

  /** Cancels an import before it is confirmed. `409 IMPORT_NOT_CANCELLABLE` afterwards. */
  async cancel(companyId: string, id: string): Promise<LeaveBalanceImportRow> {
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
  async get(companyId: string, id: string): Promise<LeaveBalanceImportRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(leaveBalanceImports)
        .where(and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, id)));
      if (row === undefined) {
        throw notFound();
      }
      if (!isBalanceImportStalled(row)) {
        return row;
      }
      const locked = await this.lock(tx, companyId, id);
      return isBalanceImportStalled(locked) ? this.failStalled(tx, companyId, locked) : locked;
    });
  }

  /** The company's imports, newest first. */
  async list(
    companyId: string,
    query: { limit: number; cursor?: string | undefined },
  ): Promise<{ data: LeaveBalanceImportRow[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ row: leaveBalanceImports, createdAtText })
        .from(leaveBalanceImports)
        .where(
          and(
            eq(leaveBalanceImports.companyId, companyId),
            after === undefined
              ? undefined
              : sql`(${leaveBalanceImports.createdAt}, ${leaveBalanceImports.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(desc(leaveBalanceImports.createdAt), desc(leaveBalanceImports.id))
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
    query: {
      status?: LeaveBalanceImportRowStatus | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ data: LeaveBalanceImportRowRecord[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 1)[0];
    const afterRow = after === undefined ? undefined : Number.parseInt(after, 10);
    return this.db.withTenant(companyId, async (tx) => {
      await this.get(companyId, id);
      const rows = await tx
        .select()
        .from(leaveBalanceImportRows)
        .where(
          and(
            eq(leaveBalanceImportRows.companyId, companyId),
            eq(leaveBalanceImportRows.importId, id),
            query.status === undefined
              ? undefined
              : eq(leaveBalanceImportRows.status, query.status),
            afterRow === undefined || Number.isNaN(afterRow)
              ? undefined
              : gt(leaveBalanceImportRows.rowNo, afterRow),
          ),
        )
        .orderBy(asc(leaveBalanceImportRows.rowNo))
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
   * The error report: a UTF-8 CSV with a BOM, the original columns plus `kesalahan`, for the
   * invalid and skipped rows, in the downloader's language. Formula-like cells are neutralized.
   */
  async errorReport(companyId: string, id: string): Promise<{ csv: string; fileName: string }> {
    return this.db.withTenant(companyId, async (tx) => {
      const imported = await this.get(companyId, id);
      const rows = await tx
        .select()
        .from(leaveBalanceImportRows)
        .where(
          and(
            eq(leaveBalanceImportRows.companyId, companyId),
            eq(leaveBalanceImportRows.importId, id),
            or(
              inArray(leaveBalanceImportRows.status, ['invalid', 'skipped']),
              sql`jsonb_array_length(${leaveBalanceImportRows.errors}) > 0`,
            ),
          ),
        )
        .orderBy(asc(leaveBalanceImportRows.rowNo));
      const headers = imported.headers ?? [];
      const userId = currentUserId();
      const locale =
        (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
      const csv = toCsv([
        [...headers, 'kesalahan'],
        ...rows.map((row) => [
          ...headers.map((_, index) => row.data.cells[index] ?? ''),
          describeBalanceRowErrors(row.errors, locale),
        ]),
      ]);
      return {
        csv,
        fileName: `kesalahan-impor-saldo-${imported.createdAt.toISOString().slice(0, 10)}.csv`,
      };
    });
  }

  /** The template: XLSX with the "Petunjuk" sheet (the start date and type codes), or CSV. */
  async template(
    companyId: string,
    format: LeaveBalanceImportFormat,
  ): Promise<{ body: Buffer; contentType: string; fileName: string }> {
    const facts = await this.db.withTenant(companyId, async () => ({
      leaveStartDate: (await this.settings.of(companyId)).leaveStartDate,
      types: (await this.types.list(companyId, { includeArchived: false }))
        .filter((type) => type.policy.tracksBalance)
        .map((type) => ({ code: type.code, name: type.name })),
    }));
    return format === 'xlsx'
      ? {
          body: await xlsxBalanceTemplate(facts),
          contentType: XLSX_MIME_TYPE,
          fileName: 'templat-impor-saldo-cuti.xlsx',
        }
      : {
          body: Buffer.from(csvBalanceTemplate(facts), 'utf8'),
          contentType: `${CSV_MIME_TYPE}; charset=utf-8`,
          fileName: 'templat-impor-saldo-cuti.csv',
        };
  }

  private async enqueue(name: string, data: LeaveImportJobData): Promise<void> {
    await this.queue.add(name, data, LEAVE_JOB_OPTIONS);
  }

  private async setCancelled(
    tx: Transaction,
    companyId: string,
    before: LeaveBalanceImportRow,
    reason: string,
  ): Promise<LeaveBalanceImportRow> {
    const [after] = await tx
      .update(leaveBalanceImports)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(
        and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, before.id)),
      )
      .returning();
    if (after === undefined) {
      throw new Error('update of leave_balance_imports returned nothing');
    }
    await this.audit.record({
      entityType: 'leave_balance_import',
      entityId: before.id,
      action: 'cancel',
      companyId,
      changes: { status: { from: before.status, to: 'cancelled' } },
      metadata: { reason },
    });
    return after;
  }

  private async failStalled(
    tx: Transaction,
    companyId: string,
    before: LeaveBalanceImportRow,
  ): Promise<LeaveBalanceImportRow> {
    const [after] = await tx
      .update(leaveBalanceImports)
      .set({ status: 'failed', errorCode: 'IMPORT_STALLED', updatedAt: new Date() })
      .where(
        and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, before.id)),
      )
      .returning();
    if (after === undefined) {
      throw new Error('update of leave_balance_imports returned nothing');
    }
    await runWithContext(systemContext('leave.imports.stalled'), () =>
      this.audit.record({
        entityType: 'leave_balance_import',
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

  private async lock(
    tx: Transaction,
    companyId: string,
    id: string,
  ): Promise<LeaveBalanceImportRow> {
    const [row] = await tx
      .select()
      .from(leaveBalanceImports)
      .where(and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, id)))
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

import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import { laterDate } from '../../attendance/time/local-time';
import type { RequestContext } from '../../common/context/request-context';
import { systemContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import {
  type BalanceImportRowError,
  employees,
  type LeaveBalanceImportErrorCode,
  type LeaveBalanceImportRow,
  leaveBalanceImportRows,
  leaveBalanceImports,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import {
  readSpreadsheet,
  SpreadsheetUnreadableError,
} from '../../people/imports/spreadsheet-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { FilesService } from '../../platform/storage/files.service';
import { ObjectStorage } from '../../platform/storage/object-storage';
import { LeaveFacts } from '../leave-facts';
import { LeaveLedgerService, type NewLedgerEntry } from '../ledger/leave-ledger.service';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { leaveYearOf } from '../policies/policy-rules';
import { LeaveTypesService } from '../types/leave-types.service';
import {
  type BalanceImportLookups,
  checkBalanceRows,
  DEFAULT_OPENING_NOTE,
  isEmptyBalanceRow,
  MAX_BALANCE_IMPORT_ROWS,
  mapBalanceHeaders,
  type NormalizedBalanceRow,
  normalizeBalanceRow,
} from './balance-import-validation';
import { BALANCE_IMPORT_RETENTION_MS, LeaveImportJob } from './leave-import-jobs';

/** Rows are written in chunks of this size, each in its own transaction (progress for the web). */
const CHUNK = 200;

/**
 * The background work of opening-balance imports (LEV-08), in each company's tenant context:
 * validating a file, committing its valid rows (in chunks under the employee lock, each row checked
 * again for an opening balance), and the daily cleanup. Each valid row writes, in the leave year
 * that contains the leave start date (or the join date, for a later hire), an `adjustment` of
 * `saldo − saldo_terbawa` (`opening_balance`, key `import:{importId}:{rowNo}`) and a `carry_over`
 * of `saldo_terbawa` with its expiry (key `import:{importId}:{rowNo}:carry`). Spreadsheet content
 * is never logged.
 */
@Injectable()
export class LeaveBalanceImportRunner {
  private readonly logger = new Logger(LeaveBalanceImportRunner.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly storage: ObjectStorage,
    private readonly files: FilesService,
    private readonly companies: CompaniesService,
    private readonly employees: EmployeeReader,
    private readonly settings: LeaveSettingsService,
    private readonly types: LeaveTypesService,
    private readonly facts: LeaveFacts,
    private readonly ledger: LeaveLedgerService,
  ) {}

  /** `leave.imports.validate`: reads the file and stores every row with its errors. */
  async validate(companyId: string, importId: string): Promise<void> {
    const imported = await this.load(companyId, importId);
    if (imported === undefined) {
      // The request that queued the job may not have committed yet: retry.
      throw new BalanceImportNotReadyError(importId);
    }
    if (imported.status !== 'validating') {
      return;
    }
    try {
      // A retry starts over.
      await this.db.withTenant(companyId, (tx) =>
        tx
          .delete(leaveBalanceImportRows)
          .where(
            and(
              eq(leaveBalanceImportRows.companyId, companyId),
              eq(leaveBalanceImportRows.importId, importId),
            ),
          ),
      );
      const file = await this.files.findInCompany(companyId, imported.fileId);
      const object = file === undefined ? null : await this.storage.read(file.storageKey);
      if (object === null) {
        return await this.fail(companyId, importId, 'IMPORT_FILE_INVALID');
      }
      const sheet = await readSpreadsheet(object.body, imported.format);
      const { indexOf, missing } = mapBalanceHeaders(sheet.headers);
      if (missing.length > 0) {
        return await this.fail(companyId, importId, 'IMPORT_MISSING_COLUMNS', {
          missingColumns: missing,
        });
      }
      const data = sheet.rows.filter((row) => !isEmptyBalanceRow(row.cells));
      if (data.length === 0) {
        return await this.fail(companyId, importId, 'IMPORT_EMPTY');
      }
      if (data.length > MAX_BALANCE_IMPORT_ROWS) {
        return await this.fail(companyId, importId, 'IMPORT_TOO_MANY_ROWS', {
          maxRows: MAX_BALANCE_IMPORT_ROWS,
          rows: data.length,
        });
      }
      const startDate = (await this.settings.of(companyId)).leaveStartDate;
      const normalized = data.map((row) =>
        normalizeBalanceRow(row.rowNo, row.cells, indexOf, startDate),
      );
      const checked = checkBalanceRows(normalized, await this.lookups(companyId, normalized));

      for (let start = 0; start < checked.length; start += CHUNK) {
        const chunk = checked.slice(start, start + CHUNK);
        const stillValidating = await this.db.withTenant(companyId, async (tx) => {
          const current = await this.lockImport(companyId, importId);
          if (current?.status !== 'validating') {
            return false;
          }
          await tx.insert(leaveBalanceImportRows).values(
            chunk.map((row) => ({
              companyId,
              importId,
              rowNo: row.rowNo,
              data: { cells: row.cells, values: row.values },
              errors: row.errors,
              status: row.status,
              employeeId: row.employeeId,
              leaveTypeId: row.leaveTypeId,
            })),
          );
          await tx
            .update(leaveBalanceImports)
            .set({ processedRows: start + chunk.length, updatedAt: new Date() })
            .where(
              and(
                eq(leaveBalanceImports.companyId, companyId),
                eq(leaveBalanceImports.id, importId),
              ),
            );
          return true;
        });
        if (!stillValidating) {
          return;
        }
      }

      const valid = checked.filter((row) => row.status === 'valid').length;
      await this.db.withTenant(companyId, async (tx) => {
        const current = await this.lockImport(companyId, importId);
        if (current?.status !== 'validating') {
          return;
        }
        await tx
          .update(leaveBalanceImports)
          .set({
            status: 'validated',
            headers: sheet.headers,
            totalRows: checked.length,
            validRows: valid,
            invalidRows: checked.length - valid,
            updatedAt: new Date(),
          })
          .where(
            and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
          );
        await this.audit.record({
          entityType: 'leave_balance_import',
          entityId: importId,
          action: 'validate',
          companyId,
          changes: { status: { from: 'validating', to: 'validated' } },
          metadata: { totalRows: checked.length, validRows: valid },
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
   * `leave.imports.commit`: writes each valid row's ledger entries, a chunk per transaction, under
   * the employee lock. A row whose employee left meanwhile, or that got an opening balance
   * meanwhile, is skipped with its error. Resumable: only rows still `valid` are written, and the
   * ledger keys make a repeat a no-op.
   */
  async commit(companyId: string, importId: string): Promise<void> {
    const imported = await this.load(companyId, importId);
    if (imported === undefined || imported.status === 'validated') {
      // The confirming request may not have committed yet: retry.
      throw new BalanceImportNotReadyError(importId);
    }
    if (imported.status !== 'importing') {
      return;
    }
    const settings = await this.settings.of(companyId);
    const pending = await this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(leaveBalanceImportRows)
        .where(
          and(
            eq(leaveBalanceImportRows.companyId, companyId),
            eq(leaveBalanceImportRows.importId, importId),
            eq(leaveBalanceImportRows.status, 'valid'),
          ),
        )
        .orderBy(asc(leaveBalanceImportRows.rowNo)),
    );
    for (let start = 0; start < pending.length; start += CHUNK) {
      const chunk = pending.slice(start, start + CHUNK);
      const stopped = await this.db.withTenant(companyId, async (tx) => {
        if ((await this.lockImport(companyId, importId))?.status !== 'importing') {
          return true;
        }
        const ids = [
          ...new Set(chunk.flatMap((row) => (row.employeeId === null ? [] : [row.employeeId]))),
        ];
        const locked = new Map(
          (await this.employees.lockForUpdate(companyId, ids)).map((row) => [row.id, row]),
        );
        const existing = await this.facts.openingBalances(companyId, ids);
        let imported = 0;
        let skipped = 0;
        for (const row of chunk) {
          const employee = row.employeeId === null ? undefined : locked.get(row.employeeId);
          const skip = (error: BalanceImportRowError) =>
            tx
              .update(leaveBalanceImportRows)
              .set({ status: 'skipped', errors: [...row.errors, error] })
              .where(
                and(
                  eq(leaveBalanceImportRows.companyId, companyId),
                  eq(leaveBalanceImportRows.id, row.id),
                ),
              );
          if (employee === undefined || employee.status !== 'active' || row.leaveTypeId === null) {
            await skip({ field: 'nomor_pegawai', code: 'employee_not_found' });
            skipped += 1;
            continue;
          }
          if (existing.has(`${employee.id}|${row.leaveTypeId}`)) {
            await skip({ field: 'saldo', code: 'opening_balance_exists' });
            skipped += 1;
            continue;
          }
          const values = row.data.values;
          const balance = Number(values.saldo ?? 0);
          const carried = Number(values.saldo_terbawa ?? 0);
          const anchor = laterDate(employee.joinDate, settings.leaveStartDate);
          const period = leaveYearOf(anchor, settings.leaveYearBasis, employee.joinDate);
          const key = `import:${importId}:${row.rowNo}`;
          const entries: NewLedgerEntry[] = [
            {
              employeeId: employee.id,
              leaveTypeId: row.leaveTypeId,
              period,
              entryType: 'adjustment',
              days: balance - carried,
              effectiveDate: anchor,
              reasonCode: 'opening_balance',
              note: values.catatan ?? DEFAULT_OPENING_NOTE,
              balanceImportId: importId,
              key,
            },
            {
              employeeId: employee.id,
              leaveTypeId: row.leaveTypeId,
              period,
              entryType: 'carry_over',
              days: carried,
              effectiveDate: period.start,
              expiresOn: carried > 0 ? (values.terbawa_berlaku_sampai ?? null) : null,
              balanceImportId: importId,
              key: `${key}:carry`,
            },
          ];
          await this.ledger.append(companyId, entries);
          existing.add(`${employee.id}|${row.leaveTypeId}`);
          await tx
            .update(leaveBalanceImportRows)
            .set({ status: 'imported' })
            .where(
              and(
                eq(leaveBalanceImportRows.companyId, companyId),
                eq(leaveBalanceImportRows.id, row.id),
              ),
            );
          imported += 1;
        }
        await tx
          .update(leaveBalanceImports)
          .set({
            processedRows: sql`${leaveBalanceImports.processedRows} + ${chunk.length}`,
            importedRows: sql`${leaveBalanceImports.importedRows} + ${imported}`,
            skippedRows: sql`${leaveBalanceImports.skippedRows} + ${skipped}`,
            updatedAt: new Date(),
          })
          .where(
            and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
          );
        return false;
      });
      if (stopped) {
        this.logger.warn(`Import ${importId} is no longer importing; stopping`);
        return;
      }
    }
    await this.db.withTenant(companyId, async (tx) => {
      if ((await this.lockImport(companyId, importId))?.status !== 'importing') {
        return;
      }
      const [done] = await tx
        .update(leaveBalanceImports)
        .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
        .where(
          and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
        )
        .returning();
      await this.audit.record({
        entityType: 'leave_balance_import',
        entityId: importId,
        action: 'complete',
        companyId,
        changes: { status: { from: 'importing', to: 'completed' } },
        metadata: { importedRows: done?.importedRows ?? 0, skippedRows: done?.skippedRows ?? 0 },
      });
    });
  }

  /**
   * The daily cleanup: deletes imports created more than 30 days ago (their rows cascade; the
   * ledger rows stay) and soft-deletes their files, one tenant transaction per company.
   */
  async cleanup(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - BALANCE_IMPORT_RETENTION_MS);
    let deleted = 0;
    for (const company of await this.companies.all({ activeOnly: false })) {
      deleted += await this.db.withTenant(company.id, async (tx) => {
        const old = await tx
          .delete(leaveBalanceImports)
          .where(
            and(
              eq(leaveBalanceImports.companyId, company.id),
              lt(leaveBalanceImports.createdAt, cutoff),
            ),
          )
          .returning({ id: leaveBalanceImports.id, fileId: leaveBalanceImports.fileId });
        for (const row of old) {
          await this.files.softDelete(row.fileId, 'import_expired');
        }
        if (old.length > 0) {
          await this.audit.record({
            entityType: 'leave_balance_import',
            action: 'purge',
            companyId: company.id,
            metadata: { deleted: old.length, cutoff: cutoff.toISOString() },
          });
        }
        return old.length;
      });
    }
    this.logger.log(`Deleted ${deleted} opening-balance imports older than 30 days`);
    return deleted;
  }

  /** Marks the import failed with a file-level code (and details, such as the missing columns). */
  async fail(
    companyId: string,
    importId: string,
    errorCode: LeaveBalanceImportErrorCode,
    errorDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const current = await this.lockImport(companyId, importId);
      if (current?.status !== 'validating' && current?.status !== 'importing') {
        return;
      }
      await tx
        .update(leaveBalanceImports)
        .set({
          status: 'failed',
          errorCode,
          errorDetail: errorDetail ?? null,
          updatedAt: new Date(),
        })
        .where(
          and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
        );
      await this.audit.record({
        entityType: 'leave_balance_import',
        entityId: importId,
        action: 'fail',
        companyId,
        changes: { status: { from: current.status, to: 'failed' } },
        metadata: { errorCode, ...errorDetail },
      });
    });
  }

  /** The commit runs as the HR user who confirmed the import (the ledger's `created_by`). */
  async commitContext(companyId: string, importId: string): Promise<RequestContext> {
    const row = await this.load(companyId, importId);
    if (row === undefined || row.status === 'validated') {
      throw new BalanceImportNotReadyError(importId);
    }
    return row.confirmedBy === null
      ? systemContext(LeaveImportJob.Commit)
      : {
          ...systemContext(LeaveImportJob.Commit),
          actor: { type: 'user', userId: row.confirmedBy, sessionId: null },
        };
  }

  private async lookups(
    companyId: string,
    rows: readonly NormalizedBalanceRow[],
  ): Promise<BalanceImportLookups> {
    return this.db.withTenant(companyId, async (tx) => {
      const active = await tx
        .select({ id: employees.id, employeeNo: employees.employeeNo })
        .from(employees)
        .where(and(eq(employees.companyId, companyId), eq(employees.status, 'active')));
      const wanted = new Set(rows.map((row) => row.values.nomor_pegawai));
      const found = active.filter((row) => wanted.has(row.employeeNo));
      const types = await this.types.list(companyId, { includeArchived: false });
      return {
        employees: new Map(found.map((row) => [row.employeeNo, { id: row.id }])),
        types: new Map(
          types.map((type) => [
            type.code.toUpperCase(),
            { id: type.id, tracked: type.policy.tracksBalance },
          ]),
        ),
        openingBalances: await this.facts.openingBalances(
          companyId,
          found.map((row) => row.id),
        ),
      };
    });
  }

  private async load(
    companyId: string,
    importId: string,
  ): Promise<LeaveBalanceImportRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(leaveBalanceImports)
        .where(
          and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
        );
      return row;
    });
  }

  private async lockImport(
    companyId: string,
    importId: string,
  ): Promise<LeaveBalanceImportRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(leaveBalanceImports)
      .where(
        and(eq(leaveBalanceImports.companyId, companyId), eq(leaveBalanceImports.id, importId)),
      )
      .for('update');
    return row;
  }
}

/**
 * The import is not visible yet, or not in the state its job expects: the request that queued the
 * job commits after queueing (so a queue failure rolls it back). BullMQ retries.
 */
export class BalanceImportNotReadyError extends Error {
  override readonly name = 'BalanceImportNotReadyError';

  constructor(importId: string) {
    super(`Import ${importId} is not ready yet`);
  }
}

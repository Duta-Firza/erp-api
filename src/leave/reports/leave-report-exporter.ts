import { Injectable } from '@nestjs/common';
import { periodLabel } from '../../attendance/reports/report-rules';
import { AttendanceTimezone } from '../../attendance/time/attendance-timezone';
import { localDateOf } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import {
  EXPORT_CONTENT_TYPES,
  type ExportSheet,
  exportFile,
  type SheetFormat,
} from '../../common/export/sheet-export';
import { ProblemException } from '../../common/problem/problem.exception';
import { fieldProblem } from '../../common/problem/problems';
import type {
  EmploymentStatus,
  EmploymentType,
  LeaveRequestStatus,
  LedgerEntryType,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import type { LeaveReportView } from '../admin/leave-admin.schemas';
import { LeaveAdminViews } from '../admin/leave-admin-views';
import { LEAVE_REPORT_LABELS, type LeaveReportLabels } from './leave-report-labels';
import { balancesSheet, ledgerSheet, requestsSheet } from './leave-report-sheets';

/** An export larger than this answers `422 EXPORT_TOO_LARGE` (LEV-08, as ATT-10). */
export const MAX_LEAVE_EXPORT_ROWS = 100_000;

/** Every filter of the three views; each view reads its own. */
export interface LeaveExportFilters {
  readonly leaveTypeId?: string | undefined;
  readonly periodStart?: string | undefined;
  readonly departmentId?: string | undefined;
  readonly workLocationId?: string | undefined;
  readonly employmentType?: EmploymentType | undefined;
  readonly employmentStatus?: EmploymentStatus | undefined;
  readonly status?: LeaveRequestStatus | undefined;
  readonly origin?: 'self' | 'hr' | undefined;
  readonly employeeId?: string | undefined;
  readonly entryType?: LedgerEntryType | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

export interface LeaveReportFile {
  readonly body: Buffer;
  readonly contentType: string;
  readonly fileName: string;
  readonly rowCount: number;
}

/**
 * Exports a HR leave view (LEV-08 "Ekspor") as XLSX or CSV within the row limit, with headers and
 * labels in the downloader's language (`users.locale`), named for example
 * `cuti-saldo-DF-2026.xlsx`. Each export is audited as `leave_report · export` with its view,
 * filters, format and row count. Runs in the request's tenant transaction.
 */
@Injectable()
export class LeaveReportExporter {
  /** The row limit; tests lower it. */
  maxRows = MAX_LEAVE_EXPORT_ROWS;

  constructor(
    private readonly views: LeaveAdminViews,
    private readonly users: UsersService,
    private readonly companies: CompaniesService,
    private readonly timezone: AttendanceTimezone,
    private readonly audit: AuditService,
  ) {}

  async export(
    companyId: string,
    view: LeaveReportView,
    filters: LeaveExportFilters,
    format: SheetFormat,
  ): Promise<LeaveReportFile> {
    const applied = viewFilters(view, filters);
    const total = await this.count(companyId, view, applied);
    if (total > this.maxRows) {
      throw new ProblemException({
        status: 422,
        code: 'EXPORT_TOO_LARGE',
        detail: `The export has ${total} rows, more than ${this.maxRows}. Narrow the filters.`,
        extensions: { rowCount: total, maxRows: this.maxRows },
      });
    }
    const userId = currentUserId();
    const locale =
      (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
    const labels = LEAVE_REPORT_LABELS[locale];
    const company = await this.companies.require(companyId);
    const { sheet, period } = await this.sheet(companyId, view, applied, labels, locale);
    const body = await exportFile(sheet, format);
    await this.audit.record({
      entityType: 'leave_report',
      entityId: null,
      action: 'export',
      metadata: { view, format, filters: applied, rowCount: sheet.rows.length },
    });
    return {
      body,
      contentType: EXPORT_CONTENT_TYPES[format],
      fileName: `${labels.files[view]}-${company.code}-${period}.${format}`,
      rowCount: sheet.rows.length,
    };
  }

  private async count(
    companyId: string,
    view: LeaveReportView,
    filters: LeaveExportFilters,
  ): Promise<number> {
    switch (view) {
      case 'balances':
        return this.views.balanceCount(companyId, filters);
      case 'requests':
        return this.views.requestCount(companyId, this.requestFilters(filters));
      case 'ledger':
        return this.views.ledgerCount(companyId, this.ledgerFilters(filters));
    }
  }

  private async sheet(
    companyId: string,
    view: LeaveReportView,
    filters: LeaveExportFilters,
    labels: LeaveReportLabels,
    locale: 'id' | 'en',
  ): Promise<{ sheet: ExportSheet; period: string }> {
    switch (view) {
      case 'balances': {
        const { rows } = await this.views.allBalances(companyId, filters);
        const date =
          filters.periodStart ?? localDateOf(await this.timezone.ofCompany(companyId), new Date());
        return { sheet: balancesSheet(rows, labels), period: date.slice(0, 4) };
      }
      case 'requests': {
        const applied = this.requestFilters(filters);
        return {
          sheet: requestsSheet(
            await this.views.allRequests(companyId, applied),
            labels,
            await this.timezone.ofCompany(companyId),
          ),
          period: periodLabel(applied.from ?? '', applied.to ?? ''),
        };
      }
      case 'ledger': {
        const applied = this.ledgerFilters(filters);
        return {
          sheet: ledgerSheet(await this.views.allLedger(companyId, applied, locale), labels),
          period: periodLabel(applied.from, applied.to),
        };
      }
    }
  }

  private requestFilters(filters: LeaveExportFilters) {
    const { from, to } = requirePeriod(filters);
    this.views.checkPeriod(from, to);
    return {
      from,
      to,
      status: filters.status,
      leaveTypeId: filters.leaveTypeId,
      departmentId: filters.departmentId,
      origin: filters.origin,
      employeeId: filters.employeeId,
      q: filters.q,
    };
  }

  private ledgerFilters(filters: LeaveExportFilters) {
    const { from, to } = requirePeriod(filters);
    return {
      from,
      to,
      entryType: filters.entryType,
      leaveTypeId: filters.leaveTypeId,
      departmentId: filters.departmentId,
      q: filters.q,
    };
  }
}

function requirePeriod(filters: LeaveExportFilters): { from: string; to: string } {
  if (filters.from === undefined) {
    throw fieldProblem('DATE_RANGE_REQUIRED', 'from', 'This view needs a period.');
  }
  if (filters.to === undefined) {
    throw fieldProblem('DATE_RANGE_REQUIRED', 'to', 'This view needs a period.');
  }
  return { from: filters.from, to: filters.to };
}

/** The filters that apply to the view and were given (for the query and the audit entry). */
function viewFilters(view: LeaveReportView, filters: LeaveExportFilters): LeaveExportFilters {
  const keys: Record<LeaveReportView, readonly (keyof LeaveExportFilters)[]> = {
    balances: [
      'leaveTypeId',
      'periodStart',
      'departmentId',
      'workLocationId',
      'employmentType',
      'employmentStatus',
      'q',
    ],
    requests: ['from', 'to', 'status', 'leaveTypeId', 'departmentId', 'origin', 'employeeId', 'q'],
    ledger: ['from', 'to', 'entryType', 'leaveTypeId', 'departmentId', 'q'],
  };
  return Object.fromEntries(
    keys[view].flatMap((key) => {
      const value = filters[key];
      return value === undefined || value === '' ? [] : [[key, value]];
    }),
  ) as LeaveExportFilters;
}

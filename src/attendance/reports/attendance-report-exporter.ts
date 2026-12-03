import { Injectable } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { UsersService } from '../../iam/users/users.service';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendanceReportsService, type ReportFilters } from './attendance-reports.service';
import {
  dailySheet,
  EXPORT_CONTENT_TYPES,
  type ExportSheet,
  eventsSheet,
  exportFile,
  recapSheet,
} from './report-export';
import { REPORT_LABELS } from './report-labels';
import { type ExportFormat, MAX_EXPORT_ROWS, periodLabel, type ReportView } from './report-rules';

export interface ReportFile {
  readonly body: Buffer;
  readonly contentType: string;
  readonly fileName: string;
  readonly rowCount: number;
}

/**
 * Exports a report view (ATT-10) as XLSX or CSV, built in the API within the row limit: the sheet
 * headers and the labels are in the downloader's language (`users.locale`). Each export is audited
 * as `attendance_report · export` with its view, filters, format and row count.
 */
@Injectable()
export class AttendanceReportExporter {
  constructor(
    private readonly reports: AttendanceReportsService,
    private readonly users: UsersService,
    private readonly companies: CompaniesService,
    private readonly audit: AuditService,
  ) {}

  async export(
    companyId: string,
    view: ReportView,
    filters: ReportFilters,
    format: ExportFormat,
  ): Promise<ReportFile> {
    const total = await this.reports.count(companyId, view, filters);
    if (total > MAX_EXPORT_ROWS) {
      throw new ProblemException({
        status: 422,
        code: 'EXPORT_TOO_LARGE',
        detail: `The export has ${total} rows, more than ${MAX_EXPORT_ROWS}. Choose a shorter period.`,
        extensions: { rowCount: total, maxRows: MAX_EXPORT_ROWS },
      });
    }
    const userId = currentUserId();
    const locale =
      (userId === null ? undefined : await this.users.findById(userId))?.locale ?? 'id';
    const labels = REPORT_LABELS[locale];
    const sheet = await this.sheet(companyId, view, filters, labels);
    const body = await exportFile(sheet, format);
    const company = await this.companies.require(companyId);
    await this.audit.record({
      entityType: 'attendance_report',
      entityId: null,
      action: 'export',
      companyId,
      metadata: {
        view,
        format,
        filters: definedFilters(view, filters),
        rowCount: sheet.rows.length,
      },
    });
    return {
      body,
      contentType: EXPORT_CONTENT_TYPES[format],
      fileName: `${labels.files[view]}-${company.code}-${periodLabel(filters.from, filters.to)}.${format}`,
      rowCount: sheet.rows.length,
    };
  }

  private async sheet(
    companyId: string,
    view: ReportView,
    filters: ReportFilters,
    labels: (typeof REPORT_LABELS)['id'],
  ): Promise<ExportSheet> {
    switch (view) {
      case 'recap':
        return recapSheet(
          await this.reports.all((page) => this.reports.recap(companyId, filters, page)),
          labels,
        );
      case 'daily':
        return dailySheet(
          await this.reports.all((page) => this.reports.daily(companyId, filters, page)),
          labels,
        );
      case 'events':
        return eventsSheet(
          await this.reports.all((page) => this.reports.events(companyId, filters, page)),
          labels,
        );
    }
  }
}

/** The filters that apply to the view and were given, for the audit entry. */
function definedFilters(view: ReportView, filters: ReportFilters): Record<string, unknown> {
  const applicable: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
    departmentId: filters.departmentId,
    workLocationId: filters.workLocationId,
    employmentType: filters.employmentType,
    workArrangement: filters.workArrangement,
    q: filters.q,
    status: view === 'daily' ? filters.status : undefined,
    flags: view === 'events' && filters.flags?.length ? filters.flags : undefined,
    includeVoided: view === 'events' && filters.includeVoided === true ? true : undefined,
  };
  return Object.fromEntries(Object.entries(applicable).filter(([, value]) => value !== undefined));
}

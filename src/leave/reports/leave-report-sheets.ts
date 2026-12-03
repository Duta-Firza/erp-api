import { localDateOf } from '../../attendance/time/local-time';
import {
  type Cell,
  dateCell,
  type ExportSheet,
  numberCell,
  textCell,
} from '../../common/export/sheet-export';
import type {
  BalanceOverviewRow,
  LedgerListRow,
  RequestExportRow,
} from '../admin/leave-admin-views';
import {
  BALANCE_COLUMNS,
  type BalanceColumn,
  LEDGER_COLUMNS,
  type LeaveReportLabels,
  type LedgerColumn,
  REQUEST_COLUMNS,
  type RequestColumn,
} from './leave-report-labels';

export function balancesSheet(
  rows: readonly BalanceOverviewRow[],
  labels: LeaveReportLabels,
): ExportSheet {
  const cells: Record<BalanceColumn, (row: BalanceOverviewRow) => Cell> = {
    employeeNo: (row) => textCell(row.employee.employeeNo),
    fullName: (row) => textCell(row.employee.fullName),
    department: (row) => textCell(row.employee.department?.name),
    workLocation: (row) => textCell(row.employee.workLocation?.name),
    employmentType: (row) => textCell(labels.employmentTypes[row.employee.employmentType]),
    status: (row) => textCell(row.final ? labels.ended : labels.active),
    leaveType: (row) => textCell(row.balance.leaveType.name),
    periodStart: (row) => dateCell(row.balance.period.start),
    periodEnd: (row) => dateCell(row.balance.period.end),
    entitled: (row) => numberCell(row.balance.entitled),
    carriedIn: (row) => numberCell(row.balance.carriedIn),
    used: (row) => numberCell(row.balance.used),
    scheduled: (row) => numberCell(row.balance.scheduled),
    pending: (row) => numberCell(row.balance.pending),
    adjusted: (row) => numberCell(row.balance.adjusted),
    expired: (row) => numberCell(row.balance.expired),
    balance: (row) => numberCell(row.balance.balance),
    available: (row) => numberCell(row.balance.available),
  };
  return {
    name: labels.sheets.balances,
    header: BALANCE_COLUMNS.map((column) => labels.columns.balances[column]),
    rows: rows.map((row) => BALANCE_COLUMNS.map((column) => cells[column](row))),
  };
}

/** Submission and decision dates are local dates in the company's timezone. */
export function requestsSheet(
  rows: readonly RequestExportRow[],
  labels: LeaveReportLabels,
  timeZone: string,
): ExportSheet {
  const cells: Record<RequestColumn, (row: RequestExportRow) => Cell> = {
    employeeNo: (row) => textCell(row.employeeNo),
    fullName: (row) => textCell(row.fullName),
    department: (row) => textCell(row.departmentName),
    leaveType: (row) => textCell(row.leaveTypeName),
    startDate: (row) => dateCell(row.request.startDate),
    endDate: (row) => dateCell(row.request.endDate),
    halfDay: (row) =>
      textCell(row.request.halfDayPart === null ? null : labels.halfDays[row.request.halfDayPart]),
    days: (row) => numberCell(row.request.daysCount),
    status: (row) => textCell(labels.statuses[row.request.status]),
    origin: (row) => textCell(labels.origins[row.request.origin]),
    submittedOn: (row) => dateCell(localDateOf(timeZone, row.request.createdAt)),
    decidedOn: (row) =>
      dateCell(
        row.request.decidedAt === null ? null : localDateOf(timeZone, row.request.decidedAt),
      ),
    cancelKind: (row) =>
      textCell(row.request.cancelKind === null ? null : labels.cancelKinds[row.request.cancelKind]),
  };
  return {
    name: labels.sheets.requests,
    header: REQUEST_COLUMNS.map((column) => labels.columns.requests[column]),
    rows: rows.map((row) => REQUEST_COLUMNS.map((column) => cells[column](row))),
  };
}

export function ledgerSheet(
  rows: readonly LedgerListRow[],
  labels: LeaveReportLabels,
): ExportSheet {
  const cells: Record<LedgerColumn, (row: LedgerListRow) => Cell> = {
    effectiveDate: (row) => dateCell(row.row.effectiveDate),
    employeeNo: (row) => textCell(row.employee.employeeNo),
    fullName: (row) => textCell(row.employee.fullName),
    department: (row) => textCell(row.employee.department?.name),
    leaveType: (row) => textCell(row.leaveType.name),
    periodStart: (row) => dateCell(row.row.periodStart),
    entryType: (row) => textCell(labels.entryTypes[row.row.entryType]),
    description: (row) => textCell(row.label),
    days: (row) => numberCell(row.row.days),
    expiresOn: (row) => dateCell(row.row.expiresOn),
    reason: (row) =>
      textCell(row.row.reasonCode === null ? null : labels.reasons[row.row.reasonCode]),
    createdBy: (row) => textCell(row.createdBy?.fullName ?? labels.system),
  };
  return {
    name: labels.sheets.ledger,
    header: LEDGER_COLUMNS.map((column) => labels.columns.ledger[column]),
    rows: rows.map((row) => LEDGER_COLUMNS.map((column) => cells[column](row))),
  };
}

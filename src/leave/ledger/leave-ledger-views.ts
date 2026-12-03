import { Injectable } from '@nestjs/common';
import { localDateOf } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import type { EmployeeRow, LeaveLedgerRow } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { formatDate, formatDateRange } from '../../platform/notifications/notification-links';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { type LeaveYear, leaveYearOf } from '../policies/policy-rules';
import { LeaveTypesService } from '../types/leave-types.service';
import { LeaveLedgerService } from './leave-ledger.service';
import { round2 } from './ledger-rules';

const MONTHS = {
  id: [
    'Januari',
    'Februari',
    'Maret',
    'April',
    'Mei',
    'Juni',
    'Juli',
    'Agustus',
    'September',
    'Oktober',
    'November',
    'Desember',
  ],
  en: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
} as const;

/** Request dates for usage and reversal labels ("Cuti 10–12 Des 2026"). */
export type RequestRanges = ReadonlyMap<string, { from: string; to: string }>;

/** A readable label for a ledger row (LEV-03, "Labels"). */
export function ledgerLabel(
  row: LeaveLedgerRow,
  locale: 'id' | 'en',
  ranges: RequestRanges,
): string {
  const id = locale === 'id';
  const year = row.periodStart.slice(0, 4);
  const range = row.leaveRequestId === null ? undefined : ranges.get(row.leaveRequestId);
  const dates =
    range === undefined
      ? formatDate(row.effectiveDate, locale)
      : formatDateRange(range.from, range.to, locale);
  switch (row.entryType) {
    case 'grant':
      return id ? `Hak cuti ${year}` : `Entitlement ${year}`;
    case 'accrual': {
      const month = MONTHS[locale][Number(row.effectiveDate.slice(5, 7)) - 1] ?? '';
      return id
        ? `Akrual ${month} ${row.effectiveDate.slice(0, 4)}`
        : `Accrual ${month} ${row.effectiveDate.slice(0, 4)}`;
    }
    case 'usage':
      return id ? `Cuti ${dates}` : `Leave ${dates}`;
    case 'reversal':
      return id ? `Pembatalan cuti ${dates}` : `Leave cancelled ${dates}`;
    case 'adjustment':
      if (row.reasonCode === 'opening_balance') {
        return id ? 'Saldo awal' : 'Opening balance';
      }
      return id ? `Penyesuaian HR: ${row.note ?? ''}` : `HR adjustment: ${row.note ?? ''}`;
    case 'carry_over': {
      const next = String(Number(row.effectiveDate.slice(0, 4)) + 1);
      if (row.days < 0) {
        return id ? `Sisa dibawa ke ${next}` : `Carried to ${next}`;
      }
      return row.expiresOn === null
        ? id
          ? 'Sisa dari tahun sebelumnya'
          : 'Carried from the previous year'
        : id
          ? `Sisa dari tahun sebelumnya, berlaku s.d. ${formatDate(row.expiresOn, locale)}`
          : `Carried from the previous year, valid until ${formatDate(row.expiresOn, locale)}`;
    }
    case 'expiry':
      return id ? 'Hangus' : 'Expired';
  }
}

/**
 * Ledger lists for people (LEV-03): one employee's rows of a type and leave year, oldest first,
 * with a running balance and readable labels. Runs in the request's tenant transaction.
 */
@Injectable()
export class LeaveLedgerViews {
  constructor(
    private readonly ledger: LeaveLedgerService,
    private readonly employees: EmployeeReader,
    private readonly settings: LeaveSettingsService,
    private readonly companies: CompaniesService,
    private readonly types: LeaveTypesService,
  ) {}

  /** The signed-in user's active employment in the company, or `403 NOT_AN_EMPLOYEE`. */
  async ownEmployee(companyId: string): Promise<EmployeeRow> {
    const userId = currentUserId();
    const id = userId === null ? undefined : await this.employees.activeIdOfUser(companyId, userId);
    const [row] = id === undefined ? [] : await this.employees.rowsByIds(companyId, [id]);
    if (row === undefined) {
      throw new ProblemException({
        status: 403,
        code: 'NOT_AN_EMPLOYEE',
        detail: 'You have no employment in this company.',
      });
    }
    return row;
  }

  /** An employee of the company (any status), or `404`. */
  async employee(companyId: string, employeeId: string): Promise<EmployeeRow> {
    const [row] = await this.employees.rowsByIds(companyId, [employeeId]);
    if (row === undefined) {
      throw notFoundProblem('No such employee in this company.');
    }
    return row;
  }

  /** The leave year containing the employee's today (or the given start). */
  async periodOf(
    companyId: string,
    employee: EmployeeRow,
    periodStart?: string,
  ): Promise<LeaveYear> {
    const settings = await this.settings.of(companyId);
    const company = await this.companies.require(companyId);
    const date = periodStart ?? localDateOf(company.defaultTimezone, new Date());
    return leaveYearOf(date, settings.leaveYearBasis, employee.joinDate);
  }

  async entries(
    companyId: string,
    employee: EmployeeRow,
    leaveTypeId: string,
    periodStart: string | undefined,
    locale: 'id' | 'en',
    ranges: RequestRanges = new Map(),
  ) {
    await this.types.row(companyId, leaveTypeId);
    const period = await this.periodOf(companyId, employee, periodStart);
    const rows = (await this.ledger.rowsOf(companyId, employee.id, leaveTypeId)).filter(
      (row) => row.periodStart === period.start,
    );
    let running = 0;
    return {
      period,
      entries: rows.map((row) => {
        running = round2(running + row.days);
        return {
          id: row.id,
          entryType: row.entryType,
          days: row.days,
          effectiveDate: row.effectiveDate,
          expiresOn: row.expiresOn,
          label: ledgerLabel(row, locale, ranges),
          reasonCode: row.reasonCode,
          note: row.note,
          leaveRequestId: row.leaveRequestId,
          runningBalance: running,
        };
      }),
    };
  }
}

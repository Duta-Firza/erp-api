import { Injectable } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AttendanceTimezone } from '../../attendance/time/attendance-timezone';
import { localDateOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import {
  type EmployeeRow,
  type LeaveCategory,
  type LeaveColor,
  type LeaveSettingsRow,
  leaveRequestDays,
  leaveRequests,
} from '../../db/schema';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { round2 } from '../ledger/ledger-rules';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { anniversary, type LeaveYear, leaveYearOf, nextLeaveYear } from '../policies/policy-rules';
import { LeaveTypesService, type LeaveTypeView } from '../types/leave-types.service';
import { type BalanceNumbers, type BalanceRequestDay, balanceNumbers } from './balance-rules';

export interface LeaveTypeRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly color: LeaveColor;
  readonly category: LeaveCategory;
}

export interface LeaveBalanceView extends BalanceNumbers {
  readonly leaveType: LeaveTypeRef;
}

export interface BalanceOptions {
  /** The local date to compute with; defaults to each employee's today (attendance timezone). */
  readonly today?: string;
  /** Any date of the leave year to show; defaults to the year containing today. */
  readonly periodDate?: string;
  /** LEV-08: the date per employee (an ended employment's end date), before `periodDate`. */
  readonly periodDateOf?: (employee: EmployeeRow) => string | undefined;
  /** LEV-08: only these types (tracked, archived included). */
  readonly leaveTypeIds?: readonly string[];
  /** LEV-08: also types the employment type is not eligible for and that have no rows. */
  readonly includeIneligible?: boolean;
}

export interface UntrackedUsageView {
  readonly period: LeaveYear;
  readonly types: { leaveType: LeaveTypeRef; days: number }[];
}

interface RequestDayRow extends BalanceRequestDay {
  readonly employeeId: string;
  readonly leaveTypeId: string;
  readonly status: 'pending' | 'approved';
}

const toRef = (type: LeaveTypeView): LeaveTypeRef => ({
  id: type.id,
  code: type.code,
  name: type.name,
  color: type.color,
  category: type.category,
});

/**
 * Leave balances (LEV-06, reused by LEV-08): per employee and tracked type, the numbers of a leave
 * year summed from the ledger on read, with the pending and approved days of their requests. Local
 * dates are the employee's, in their attendance timezone. Runs in the request's tenant transaction.
 */
@Injectable()
export class LeaveBalancesService {
  constructor(
    private readonly db: DbContext,
    private readonly types: LeaveTypesService,
    private readonly settings: LeaveSettingsService,
    private readonly ledger: LeaveLedgerService,
    private readonly timezone: AttendanceTimezone,
  ) {}

  /** The employee's local date (attendance timezone). */
  async todayOf(companyId: string, employee: EmployeeRow, now: Date = new Date()): Promise<string> {
    return localDateOf(await this.timezone.of(companyId, employee), now);
  }

  /**
   * One employee's balances: each active tracked type the employee's employment type is eligible
   * for, or that has rows in the leave year.
   */
  async ofEmployee(
    companyId: string,
    employee: EmployeeRow,
    options: BalanceOptions = {},
  ): Promise<LeaveBalanceView[]> {
    return (await this.ofEmployees(companyId, [employee], options)).get(employee.id) ?? [];
  }

  /** {@link ofEmployee} for many employees of the company at once, by employee ID. */
  async ofEmployees(
    companyId: string,
    employees: readonly EmployeeRow[],
    options: BalanceOptions = {},
  ): Promise<Map<string, LeaveBalanceView[]>> {
    const result = new Map<string, LeaveBalanceView[]>();
    if (employees.length === 0) {
      return result;
    }
    const settings = await this.settings.of(companyId);
    const only = options.leaveTypeIds;
    const types = (
      await this.types.list(companyId, { includeArchived: only !== undefined })
    ).filter(
      (type) =>
        type.policy.tracksBalance && (only === undefined ? !type.archived : only.includes(type.id)),
    );
    const ids = employees.map((employee) => employee.id);
    const rows = groupBy(
      await this.ledger.rowsOfEmployees(companyId, ids),
      (row) => `${row.employeeId}|${row.leaveTypeId}`,
    );
    const days = groupBy(
      await this.requestDays(companyId, ids),
      (day) => `${day.employeeId}|${day.leaveTypeId}`,
    );
    const zoneOf = await this.timezone.resolver(companyId);
    const now = new Date();
    for (const employee of employees) {
      const today = options.today ?? localDateOf(zoneOf(employee), now);
      const period = leaveYearOf(
        options.periodDateOf?.(employee) ?? options.periodDate ?? today,
        settings.leaveYearBasis,
        employee.joinDate,
      );
      const next = nextLeaveYear(period, settings.leaveYearBasis, employee.joinDate);
      const views: LeaveBalanceView[] = [];
      for (const type of types) {
        const typeRows = rows.get(`${employee.id}|${type.id}`) ?? [];
        const eligible = type.policy.eligibleEmploymentTypes.includes(employee.employmentType);
        if (
          !eligible &&
          options.includeIneligible !== true &&
          !typeRows.some((row) => row.periodStart === period.start)
        ) {
          continue;
        }
        const ofType = days.get(`${employee.id}|${type.id}`) ?? [];
        views.push({
          leaveType: toRef(type),
          ...balanceNumbers({
            rows: typeRows,
            period,
            next,
            today,
            pendingDays: ofType.filter((day) => day.status === 'pending'),
            approvedDays: ofType.filter((day) => day.status === 'approved'),
            expiryWarningDays: settings.expiryWarningDays,
            grants: {
              employeeId: employee.id,
              leaveTypeId: type.id,
              policy: type.policy,
              basis: settings.leaveYearBasis,
              joinDate: employee.joinDate,
              endDate: employee.endDate,
              startDate: settings.leaveStartDate,
            },
          }),
        });
      }
      result.set(employee.id, views);
    }
    return result;
  }

  /**
   * The days used per untracked type in a leave year (LEV-06 "Jenis cuti lainnya"): the active days
   * of approved requests. Lists the active untracked types the employee's employment type is
   * eligible for, and any other untracked type with days in the year.
   */
  async untrackedUsage(
    companyId: string,
    employee: EmployeeRow,
    year?: number,
  ): Promise<UntrackedUsageView> {
    const settings = await this.settings.of(companyId);
    const period =
      year === undefined
        ? leaveYearOf(
            await this.todayOf(companyId, employee),
            settings.leaveYearBasis,
            employee.joinDate,
          )
        : leaveYearStarting(year, settings, employee.joinDate);
    const sums = await this.db
      .requireTransaction()
      .select({
        leaveTypeId: leaveRequests.leaveTypeId,
        days: sql<string>`sum(${leaveRequestDays.amount})`,
      })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.employeeId, employee.id),
          eq(leaveRequestDays.active, true),
          eq(leaveRequestDays.periodStart, period.start),
          eq(leaveRequests.status, 'approved'),
        ),
      )
      .groupBy(leaveRequests.leaveTypeId);
    const used = new Map(sums.map((row) => [row.leaveTypeId, round2(Number(row.days))]));
    const types = (await this.types.list(companyId, { includeArchived: true })).filter(
      (type) =>
        !type.policy.tracksBalance &&
        ((used.get(type.id) ?? 0) > 0 ||
          (!type.archived &&
            type.policy.eligibleEmploymentTypes.includes(employee.employmentType))),
    );
    return {
      period,
      types: types.map((type) => ({ leaveType: toRef(type), days: used.get(type.id) ?? 0 })),
    };
  }

  /** The active days of the employees' pending and approved requests, any type. */
  private async requestDays(
    companyId: string,
    employeeIds: readonly string[],
  ): Promise<RequestDayRow[]> {
    const rows = await this.db
      .requireTransaction()
      .select({
        employeeId: leaveRequestDays.employeeId,
        leaveTypeId: leaveRequests.leaveTypeId,
        status: leaveRequests.status,
        leaveRequestId: leaveRequestDays.leaveRequestId,
        periodStart: leaveRequestDays.periodStart,
        date: leaveRequestDays.date,
        amount: leaveRequestDays.amount,
      })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          inArray(leaveRequestDays.employeeId, [...employeeIds]),
          eq(leaveRequestDays.active, true),
          inArray(leaveRequests.status, ['pending', 'approved']),
        ),
      );
    return rows.flatMap((row) =>
      row.status === 'pending' || row.status === 'approved' ? [{ ...row, status: row.status }] : [],
    );
  }
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [item]);
    } else {
      group.push(item);
    }
  }
  return groups;
}

/**
 * The leave year that starts in a calendar year: that calendar year, or the year from the join
 * date's anniversary in it.
 */
export function leaveYearStarting(
  year: number,
  settings: Pick<LeaveSettingsRow, 'leaveYearBasis'>,
  joinDate: string,
): LeaveYear {
  const start =
    settings.leaveYearBasis === 'calendar'
      ? `${String(year).padStart(4, '0')}-01-01`
      : anniversary(joinDate, year);
  return leaveYearOf(start, settings.leaveYearBasis, joinDate);
}

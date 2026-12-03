import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  departments,
  type EmployeeRow,
  type EmploymentStatus,
  type EmploymentType,
  employees,
  type LeaveLedgerRow,
  type LedgerEntryType,
  leaveLedger,
  leaveRequests,
  leaveTypes,
  users,
  workLocations,
} from '../../db/schema';
import type { Ref } from '../../people/employees/employee-reader';
import { LeaveBalancesService, type LeaveBalanceView } from '../balances/leave-balances.service';
import { ledgerLabel } from '../ledger/leave-ledger-views';
import { type LeaveRequestListQuery, LeaveRequestViews } from '../requests/leave-request-views';
import { LeaveTypesService, type LeaveTypeView } from '../types/leave-types.service';
import { MAX_PERIOD_MONTHS, periodRangeProblem } from './admin-rules';

/** The filters of the "Saldo" view (LEV-08). */
export interface BalanceFilters {
  readonly leaveTypeId?: string | undefined;
  readonly periodStart?: string | undefined;
  readonly departmentId?: string | undefined;
  readonly workLocationId?: string | undefined;
  readonly employmentType?: EmploymentType | undefined;
  readonly employmentStatus?: EmploymentStatus | undefined;
  readonly q?: string | undefined;
}

/** The filters of the "Mutasi" view (LEV-08). */
export interface LedgerFilters {
  readonly from: string;
  readonly to: string;
  readonly entryType?: LedgerEntryType | undefined;
  readonly leaveTypeId?: string | undefined;
  readonly departmentId?: string | undefined;
  readonly q?: string | undefined;
}

export interface Page {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface AdminEmployee {
  readonly id: string;
  readonly employeeNo: string;
  readonly fullName: string;
  readonly department: Ref | null;
  readonly workLocation: Ref | null;
  readonly employmentType: EmploymentType;
  readonly status: EmploymentStatus;
  readonly joinDate: string;
  readonly endDate: string | null;
}

export interface BalanceOverviewRow {
  readonly employee: AdminEmployee;
  readonly final: boolean;
  readonly balance: LeaveBalanceView;
}

export interface LedgerListRow {
  readonly row: LeaveLedgerRow;
  readonly employee: Pick<AdminEmployee, 'id' | 'employeeNo' | 'fullName' | 'department'>;
  readonly leaveType: Pick<LeaveTypeView, 'id' | 'code' | 'name' | 'color' | 'category'>;
  readonly label: string;
  readonly createdBy: { readonly id: string; readonly fullName: string } | null;
}

/** One row of the "Pengajuan" export. */
export interface RequestExportRow {
  readonly request: typeof leaveRequests.$inferSelect;
  readonly employeeNo: string;
  readonly fullName: string;
  readonly departmentName: string | null;
  readonly leaveTypeName: string;
}

/** Employees per batch when an export computes balances. */
const BALANCE_BATCH = 500;

const creators = alias(users, 'creator');

const ref = (
  id: string | null,
  code: string | null,
  name: string | null,
  archivedAt: Date | null,
): Ref | null =>
  id === null || code === null || name === null
    ? null
    : { id, code, name, archived: archivedAt !== null };

/**
 * The HR leave views (LEV-08) in the request's tenant transaction: "Saldo" (one row per employment
 * for one tracked type and leave year, the numbers from `LeaveBalancesService`) and "Mutasi" (the
 * ledger rows of a period). Names, departments and work locations are read-only display joins.
 * "Pengajuan" is `LeaveRequestViews.list`.
 */
@Injectable()
export class LeaveAdminViews {
  constructor(
    private readonly db: DbContext,
    private readonly balances: LeaveBalancesService,
    private readonly types: LeaveTypesService,
    private readonly requestViews: LeaveRequestViews,
  ) {}

  /** `422 DATE_RANGE_INVALID` or `DATE_RANGE_TOO_LONG` for a period of more than 12 months. */
  checkPeriod(from: string, to: string): void {
    const problem = periodRangeProblem(from, to);
    if (problem === 'DATE_RANGE_INVALID') {
      throw fieldProblem(problem, 'from', 'The period ends before it starts.');
    }
    if (problem === 'DATE_RANGE_TOO_LONG') {
      throw fieldProblem(problem, 'to', `The period covers at most ${MAX_PERIOD_MONTHS} months.`);
    }
  }

  /**
   * The tracked type of the "Saldo" view: the given one, else ANNUAL, else the first active tracked
   * type. `422 LEAVE_TYPE_NOT_TRACKED` for a type without a balance or no tracked type at all.
   */
  async trackedType(companyId: string, leaveTypeId: string | undefined): Promise<LeaveTypeView> {
    const all = await this.types.list(companyId, { includeArchived: true });
    const tracked = all.filter((type) => type.policy.tracksBalance);
    const type =
      leaveTypeId === undefined
        ? (tracked.find((item) => item.code === 'ANNUAL' && !item.archived) ??
          tracked.find((item) => !item.archived))
        : tracked.find((item) => item.id === leaveTypeId);
    if (type === undefined) {
      throw fieldProblem(
        'LEAVE_TYPE_NOT_TRACKED',
        'leaveTypeId',
        'Choose a leave type with a balance.',
      );
    }
    return type;
  }

  /** A page of the "Saldo" view, by name. */
  async balancePage(companyId: string, filters: BalanceFilters, page: Page) {
    const type = await this.trackedType(companyId, filters.leaveTypeId);
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 2);
    const rows = await this.employeeQuery(
      companyId,
      type,
      filters,
      after === undefined
        ? undefined
        : sql`(${users.fullName}, ${employees.id}) > (${after[0]}, ${after[1]}::uuid)`,
    ).limit(page.limit + 1);
    const { data, nextCursor } = toPage(rows, page.limit, (row) => [row.fullName, row.employee.id]);
    return {
      leaveType: type,
      data: await this.balanceRows(companyId, type, filters, data),
      nextCursor,
    };
  }

  /** How many rows the "Saldo" view has (one per employment). */
  async balanceCount(companyId: string, filters: BalanceFilters): Promise<number> {
    const type = await this.trackedType(companyId, filters.leaveTypeId);
    const [row] = await this.db
      .requireTransaction()
      .select({ total: count() })
      .from(employees)
      .innerJoin(users, eq(users.id, employees.userId))
      .where(and(...this.employeeConditions(companyId, type, filters)));
    return row?.total ?? 0;
  }

  /** Every row of the "Saldo" view, for an export (check the count first). */
  async allBalances(
    companyId: string,
    filters: BalanceFilters,
  ): Promise<{ leaveType: LeaveTypeView; rows: BalanceOverviewRow[] }> {
    const type = await this.trackedType(companyId, filters.leaveTypeId);
    const people = await this.employeeQuery(companyId, type, filters, undefined);
    const rows: BalanceOverviewRow[] = [];
    for (let index = 0; index < people.length; index += BALANCE_BATCH) {
      rows.push(
        ...(await this.balanceRows(
          companyId,
          type,
          filters,
          people.slice(index, index + BALANCE_BATCH),
        )),
      );
    }
    return { leaveType: type, rows };
  }

  /** A page of the "Mutasi" view: ledger rows by effective date, newest first. */
  async ledgerPage(companyId: string, filters: LedgerFilters, page: Page, locale: 'id' | 'en') {
    this.checkPeriod(filters.from, filters.to);
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 2);
    const rows = await this.ledgerQuery(
      companyId,
      filters,
      after === undefined
        ? undefined
        : sql`(${leaveLedger.effectiveDate}, ${leaveLedger.id}) < (${after[0]}::date, ${after[1]}::uuid)`,
    ).limit(page.limit + 1);
    const { data, nextCursor } = toPage(rows, page.limit, (row) => [
      row.row.effectiveDate,
      row.row.id,
    ]);
    return { data: await this.ledgerRows(companyId, data, locale), nextCursor };
  }

  async ledgerCount(companyId: string, filters: LedgerFilters): Promise<number> {
    this.checkPeriod(filters.from, filters.to);
    const [row] = await this.db
      .requireTransaction()
      .select({ total: count() })
      .from(leaveLedger)
      .innerJoin(
        employees,
        and(
          eq(employees.companyId, leaveLedger.companyId),
          eq(employees.id, leaveLedger.employeeId),
        ),
      )
      .innerJoin(users, eq(users.id, employees.userId))
      .where(and(...this.ledgerConditions(companyId, filters)));
    return row?.total ?? 0;
  }

  /** Every row of the "Mutasi" view, for an export (check the count first). */
  async allLedger(
    companyId: string,
    filters: LedgerFilters,
    locale: 'id' | 'en',
  ): Promise<LedgerListRow[]> {
    this.checkPeriod(filters.from, filters.to);
    return this.ledgerRows(
      companyId,
      await this.ledgerQuery(companyId, filters, undefined),
      locale,
    );
  }

  /** How many requests the "Pengajuan" view has. */
  async requestCount(
    companyId: string,
    filters: Omit<LeaveRequestListQuery, 'limit' | 'cursor'>,
  ): Promise<number> {
    return this.requestViews.count(companyId, filters);
  }

  /** Every request of the "Pengajuan" view, for an export, by start date then name. */
  async allRequests(
    companyId: string,
    filters: Omit<LeaveRequestListQuery, 'limit' | 'cursor'>,
  ): Promise<RequestExportRow[]> {
    const rows = await this.db
      .requireTransaction()
      .select({
        request: leaveRequests,
        employeeNo: employees.employeeNo,
        fullName: users.fullName,
        departmentName: departments.name,
        leaveTypeName: leaveTypes.name,
      })
      .from(leaveRequests)
      .innerJoin(
        employees,
        and(
          eq(employees.companyId, leaveRequests.companyId),
          eq(employees.id, leaveRequests.employeeId),
        ),
      )
      .innerJoin(users, eq(users.id, employees.userId))
      .leftJoin(
        departments,
        and(
          eq(departments.companyId, employees.companyId),
          eq(departments.id, employees.departmentId),
        ),
      )
      .innerJoin(
        leaveTypes,
        and(
          eq(leaveTypes.companyId, leaveRequests.companyId),
          eq(leaveTypes.id, leaveRequests.leaveTypeId),
        ),
      )
      .where(and(...this.requestViews.listConditions(companyId, filters)))
      .orderBy(asc(leaveRequests.startDate), asc(users.fullName), asc(leaveRequests.id));
    return rows;
  }

  private employeeQuery(
    companyId: string,
    type: LeaveTypeView,
    filters: BalanceFilters,
    cursor: SQL | undefined,
  ) {
    return this.db
      .requireTransaction()
      .select({
        employee: employees,
        fullName: users.fullName,
        departmentCode: departments.code,
        departmentName: departments.name,
        departmentArchivedAt: departments.archivedAt,
        workLocationCode: workLocations.code,
        workLocationName: workLocations.name,
        workLocationArchivedAt: workLocations.archivedAt,
      })
      .from(employees)
      .innerJoin(users, eq(users.id, employees.userId))
      .leftJoin(
        departments,
        and(
          eq(departments.companyId, employees.companyId),
          eq(departments.id, employees.departmentId),
        ),
      )
      .leftJoin(
        workLocations,
        and(
          eq(workLocations.companyId, employees.companyId),
          eq(workLocations.id, employees.workLocationId),
        ),
      )
      .where(and(...this.employeeConditions(companyId, type, filters), cursor))
      .orderBy(asc(users.fullName), asc(employees.id));
  }

  /**
   * Employments of the status (active by default) whose employment type is eligible for the type,
   * or that have rows of it.
   */
  private employeeConditions(
    companyId: string,
    type: LeaveTypeView,
    filters: BalanceFilters,
  ): (SQL | undefined)[] {
    const needle = filters.q?.trim();
    return [
      eq(employees.companyId, companyId),
      eq(employees.status, filters.employmentStatus ?? 'active'),
      or(
        inArray(employees.employmentType, type.policy.eligibleEmploymentTypes),
        sql`exists (select 1 from ${leaveLedger} where ${leaveLedger.companyId} = ${employees.companyId} and ${leaveLedger.employeeId} = ${employees.id} and ${leaveLedger.leaveTypeId} = ${type.id})`,
      ),
      filters.departmentId === undefined
        ? undefined
        : eq(employees.departmentId, filters.departmentId),
      filters.workLocationId === undefined
        ? undefined
        : eq(employees.workLocationId, filters.workLocationId),
      filters.employmentType === undefined
        ? undefined
        : eq(employees.employmentType, filters.employmentType),
      needle === undefined || needle === ''
        ? undefined
        : or(
            ilike(users.fullName, `%${escapeLike(needle)}%`),
            ilike(employees.employeeNo, `%${escapeLike(needle)}%`),
          ),
    ];
  }

  private async balanceRows(
    companyId: string,
    type: LeaveTypeView,
    filters: BalanceFilters,
    rows: readonly {
      employee: EmployeeRow;
      fullName: string;
      departmentCode: string | null;
      departmentName: string | null;
      departmentArchivedAt: Date | null;
      workLocationCode: string | null;
      workLocationName: string | null;
      workLocationArchivedAt: Date | null;
    }[],
  ): Promise<BalanceOverviewRow[]> {
    const ended = (employee: EmployeeRow) =>
      employee.status === 'ended' && employee.endDate !== null;
    const numbers = await this.balances.ofEmployees(
      companyId,
      rows.map((row) => row.employee),
      {
        leaveTypeIds: [type.id],
        includeIneligible: true,
        ...(filters.periodStart === undefined ? {} : { periodDate: filters.periodStart }),
        periodDateOf: (employee) => (ended(employee) ? (employee.endDate ?? undefined) : undefined),
      },
    );
    return rows.flatMap((row) => {
      const balance = numbers.get(row.employee.id)?.[0];
      if (balance === undefined) {
        return [];
      }
      const { employee } = row;
      return [
        {
          employee: {
            id: employee.id,
            employeeNo: employee.employeeNo,
            fullName: row.fullName,
            department: ref(
              employee.departmentId,
              row.departmentCode,
              row.departmentName,
              row.departmentArchivedAt,
            ),
            workLocation: ref(
              employee.workLocationId,
              row.workLocationCode,
              row.workLocationName,
              row.workLocationArchivedAt,
            ),
            employmentType: employee.employmentType,
            status: employee.status,
            joinDate: employee.joinDate,
            endDate: employee.endDate,
          },
          final: ended(employee),
          balance,
        },
      ];
    });
  }

  private ledgerQuery(companyId: string, filters: LedgerFilters, cursor: SQL | undefined) {
    return this.db
      .requireTransaction()
      .select({
        row: leaveLedger,
        employeeNo: employees.employeeNo,
        departmentId: employees.departmentId,
        fullName: users.fullName,
        departmentCode: departments.code,
        departmentName: departments.name,
        departmentArchivedAt: departments.archivedAt,
        typeCode: leaveTypes.code,
        typeName: leaveTypes.name,
        typeColor: leaveTypes.color,
        typeCategory: leaveTypes.category,
        creatorName: creators.fullName,
      })
      .from(leaveLedger)
      .innerJoin(
        employees,
        and(
          eq(employees.companyId, leaveLedger.companyId),
          eq(employees.id, leaveLedger.employeeId),
        ),
      )
      .innerJoin(users, eq(users.id, employees.userId))
      .leftJoin(
        departments,
        and(
          eq(departments.companyId, employees.companyId),
          eq(departments.id, employees.departmentId),
        ),
      )
      .innerJoin(
        leaveTypes,
        and(
          eq(leaveTypes.companyId, leaveLedger.companyId),
          eq(leaveTypes.id, leaveLedger.leaveTypeId),
        ),
      )
      .leftJoin(creators, eq(creators.id, leaveLedger.createdBy))
      .where(and(...this.ledgerConditions(companyId, filters), cursor))
      .orderBy(desc(leaveLedger.effectiveDate), desc(leaveLedger.id));
  }

  private ledgerConditions(companyId: string, filters: LedgerFilters): (SQL | undefined)[] {
    const needle = filters.q?.trim();
    return [
      eq(leaveLedger.companyId, companyId),
      gte(leaveLedger.effectiveDate, filters.from),
      lte(leaveLedger.effectiveDate, filters.to),
      filters.entryType === undefined ? undefined : eq(leaveLedger.entryType, filters.entryType),
      filters.leaveTypeId === undefined
        ? undefined
        : eq(leaveLedger.leaveTypeId, filters.leaveTypeId),
      filters.departmentId === undefined
        ? undefined
        : eq(employees.departmentId, filters.departmentId),
      needle === undefined || needle === ''
        ? undefined
        : or(
            ilike(users.fullName, `%${escapeLike(needle)}%`),
            ilike(employees.employeeNo, `%${escapeLike(needle)}%`),
          ),
    ];
  }

  private async ledgerRows(
    companyId: string,
    rows: readonly {
      row: LeaveLedgerRow;
      employeeNo: string;
      departmentId: string | null;
      fullName: string;
      departmentCode: string | null;
      departmentName: string | null;
      departmentArchivedAt: Date | null;
      typeCode: string;
      typeName: string;
      typeColor: LeaveTypeView['color'];
      typeCategory: LeaveTypeView['category'];
      creatorName: string | null;
    }[],
    locale: 'id' | 'en',
  ): Promise<LedgerListRow[]> {
    const requestIds = [
      ...new Set(
        rows.flatMap((item) => (item.row.leaveRequestId === null ? [] : [item.row.leaveRequestId])),
      ),
    ];
    const ranges = new Map<string, { from: string; to: string }>();
    for (let index = 0; index < requestIds.length; index += 1000) {
      const found = await this.db
        .requireTransaction()
        .select({
          id: leaveRequests.id,
          from: leaveRequests.startDate,
          to: leaveRequests.endDate,
        })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.companyId, companyId),
            inArray(leaveRequests.id, requestIds.slice(index, index + 1000)),
          ),
        );
      for (const item of found) {
        ranges.set(item.id, { from: item.from, to: item.to });
      }
    }
    return rows.map((item) => ({
      row: item.row,
      employee: {
        id: item.row.employeeId,
        employeeNo: item.employeeNo,
        fullName: item.fullName,
        department: ref(
          item.departmentId,
          item.departmentCode,
          item.departmentName,
          item.departmentArchivedAt,
        ),
      },
      leaveType: {
        id: item.row.leaveTypeId,
        code: item.typeCode,
        name: item.typeName,
        color: item.typeColor,
        category: item.typeCategory,
      },
      label: ledgerLabel(item.row, locale, ranges),
      createdBy:
        item.row.createdBy === null
          ? null
          : { id: item.row.createdBy, fullName: item.creatorName ?? '—' },
    }));
  }
}

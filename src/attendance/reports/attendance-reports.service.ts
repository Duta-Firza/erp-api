import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import {
  type AttendanceDayRow,
  type AttendanceDayStatus,
  type AttendanceEventFlag,
  type AttendanceEventRow,
  attendanceCorrections,
  attendanceDays,
  attendanceEvents,
  attendanceEventsActive,
  attendanceEventVoids,
  departments,
  type EmploymentType,
  employees,
  users,
  type WorkArrangement,
} from '../../db/schema';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import type { Ref } from '../../people/employees/employee-reader';
import { type DayLeave, LeaveDays, leaveByDay, leaveKey, viewLeave } from '../leave/leave-days';
import { AttendanceTimezone } from '../time/attendance-timezone';
import {
  MAX_DETAIL_DAYS,
  MAX_RECAP_MONTHS,
  periodProblem,
  type RecapTotals,
  type ReportView,
  recapOf,
} from './report-rules';

/** The filters of every report view (ATT-10). `status` is for the daily view, `flags` for events. */
export interface ReportFilters {
  readonly from: string;
  readonly to: string;
  readonly departmentId?: string | undefined;
  readonly workLocationId?: string | undefined;
  readonly employmentType?: EmploymentType | undefined;
  readonly workArrangement?: WorkArrangement | undefined;
  readonly q?: string | undefined;
  readonly status?: AttendanceDayStatus | undefined;
  readonly flags?: readonly AttendanceEventFlag[] | undefined;
  /** ATT-12, events view: include the events voided by corrections (off by default). */
  readonly includeVoided?: boolean | undefined;
}

export interface ReportPage {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface ReportEmployee {
  readonly employeeId: string;
  readonly employeeNo: string;
  readonly fullName: string;
  readonly department: Ref | null;
  readonly workLocation: Ref | null;
  readonly employmentType: EmploymentType;
  readonly workArrangement: WorkArrangement;
  readonly joinDate: string;
  readonly endDate: string | null;
}

export interface RecapRow extends RecapTotals {
  readonly employee: ReportEmployee;
  /** ATT-12: days of the period with an approved correction. */
  readonly correctedDays: number;
  /** Clock events of the period with these flags. */
  readonly flaggedEvents: {
    readonly outsideLocation: number;
    readonly offline: number;
    readonly lowAccuracy: number;
  };
}

/** Where a clock event was made, without coordinates. */
export interface ReportPlace {
  readonly nearestLocation: Ref | null;
  readonly withinLocation: boolean | null;
  readonly distanceM: number | null;
  readonly address: string | null;
}

export interface DailyRow {
  readonly employee: ReportEmployee;
  readonly day: AttendanceDayRow;
  /** ATT-13: the day's approved leave. */
  readonly leave: DayLeave | null;
  readonly firstInPlace: ReportPlace | null;
  readonly lastOutPlace: ReportPlace | null;
}

export interface EventRow {
  readonly employee: ReportEmployee;
  readonly event: AttendanceEventRow;
  readonly nearestLocation: Ref | null;
  /** ATT-12: voided by a correction (listed only with `includeVoided`). */
  readonly voided: boolean;
}

/** Whether a clock event is voided (ATT-12). */
const eventVoided = sql<boolean>`exists (select 1 from ${attendanceEventVoids} where ${attendanceEventVoids.companyId} = ${attendanceEvents.companyId} and ${attendanceEventVoids.eventId} = ${attendanceEvents.id})`;

export interface Page<T> {
  readonly data: T[];
  readonly nextCursor: string | null;
}

/** Rows read per query while building an export. */
const EXPORT_BATCH = 2_000;

const employeeColumns = {
  employeeId: employees.id,
  employeeNo: employees.employeeNo,
  fullName: users.fullName,
  departmentId: employees.departmentId,
  departmentCode: departments.code,
  departmentName: departments.name,
  departmentArchivedAt: departments.archivedAt,
  workLocationId: employees.workLocationId,
  employmentType: employees.employmentType,
  workArrangement: employees.workArrangement,
  joinDate: employees.joinDate,
  endDate: employees.endDate,
};

interface EmployeeColumns {
  readonly employeeId: string;
  readonly employeeNo: string;
  readonly fullName: string;
  readonly departmentId: string | null;
  readonly departmentCode: string | null;
  readonly departmentName: string | null;
  readonly departmentArchivedAt: Date | null;
  readonly workLocationId: string | null;
  readonly employmentType: EmploymentType;
  readonly workArrangement: WorkArrangement;
  readonly joinDate: string;
  readonly endDate: string | null;
}

/**
 * Attendance reports (ATT-10) for a company: the recap per employee, the daily rows and the clock
 * events, with the same filters, paginated by name (then employee, date or time). The recap and the
 * daily view read `attendance_days` (ATT-07), the events view `attendance_events` (voided events
 * only with `includeVoided`, marked, ATT-12); flagged counts and places use active events. Ended employments
 * are included for the days they were active. Names, departments and employment fields come from a
 * read-only display join on the people tables; leave type names from the `LeaveDays` port (ATT-13).
 * Every query runs in the company's tenant context.
 */
@Injectable()
export class AttendanceReportsService {
  constructor(
    private readonly db: DbContext,
    private readonly timezone: AttendanceTimezone,
    private readonly locations: WorkLocationsService,
    private readonly leaveDays: LeaveDays,
  ) {}

  /** `422 DATE_RANGE_INVALID` or `DATE_RANGE_TOO_LONG` for a period the view cannot cover. */
  checkPeriod(view: ReportView, filters: ReportFilters): void {
    const problem = periodProblem(view, filters.from, filters.to);
    if (problem === 'DATE_RANGE_INVALID') {
      throw fieldProblem(problem, 'from', 'The period ends before it starts.');
    }
    if (problem === 'DATE_RANGE_TOO_LONG') {
      throw fieldProblem(
        problem,
        'to',
        view === 'recap'
          ? `The recap covers at most ${MAX_RECAP_MONTHS} months.`
          : `This view covers at most ${MAX_DETAIL_DAYS} days.`,
      );
    }
  }

  async recap(
    companyId: string,
    filters: ReportFilters,
    page: ReportPage,
  ): Promise<Page<RecapRow>> {
    this.checkPeriod('recap', filters);
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 2);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select(employeeColumns)
        .from(employees)
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(departments, departmentJoin())
        .where(
          and(
            ...this.employeeConditions(companyId, filters),
            after === undefined
              ? undefined
              : sql`(${users.fullName}, ${employees.id}) > (${after[0]}, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(asc(users.fullName), asc(employees.id))
        .limit(page.limit + 1);
      const { data, nextCursor } = toPage(rows, page.limit, (row) => [
        row.fullName,
        row.employeeId,
      ]);
      return { data: await this.recapRows(tx, companyId, filters, data), nextCursor };
    });
  }

  async daily(
    companyId: string,
    filters: ReportFilters,
    page: ReportPage,
  ): Promise<Page<DailyRow>> {
    this.checkPeriod('daily', filters);
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 3);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ ...employeeColumns, day: attendanceDays })
        .from(attendanceDays)
        .innerJoin(employees, employeeJoin(attendanceDays.companyId, attendanceDays.employeeId))
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(departments, departmentJoin())
        .where(
          and(
            ...this.dailyConditions(companyId, filters),
            after === undefined
              ? undefined
              : sql`(${users.fullName}, ${employees.id}, ${attendanceDays.localDate}) > (${after[0]}, ${after[1]}::uuid, ${after[2]}::date)`,
          ),
        )
        .orderBy(asc(users.fullName), asc(employees.id), asc(attendanceDays.localDate))
        .limit(page.limit + 1);
      const { data, nextCursor } = toPage(rows, page.limit, (row) => [
        row.fullName,
        row.employeeId,
        row.day.localDate,
      ]);
      return { data: await this.dailyRows(tx, companyId, data), nextCursor };
    });
  }

  async events(
    companyId: string,
    filters: ReportFilters,
    page: ReportPage,
  ): Promise<Page<EventRow>> {
    this.checkPeriod('events', filters);
    const after = page.cursor === undefined ? undefined : decodeCursor(page.cursor, 4);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ ...employeeColumns, event: attendanceEvents, voided: eventVoided })
        .from(attendanceEvents)
        .innerJoin(employees, employeeJoin(attendanceEvents.companyId, attendanceEvents.employeeId))
        .innerJoin(users, eq(users.id, employees.userId))
        .leftJoin(departments, departmentJoin())
        .where(
          and(
            ...this.eventConditions(companyId, filters),
            after === undefined
              ? undefined
              : sql`(${users.fullName}, ${employees.id}, ${attendanceEvents.occurredAt}, ${attendanceEvents.id}) > (${after[0]}, ${after[1]}::uuid, ${after[2]}::timestamptz, ${after[3]}::uuid)`,
          ),
        )
        .orderBy(
          asc(users.fullName),
          asc(employees.id),
          asc(attendanceEvents.occurredAt),
          asc(attendanceEvents.id),
        )
        .limit(page.limit + 1);
      const { data, nextCursor } = toPage(rows, page.limit, (row) => [
        row.fullName,
        row.employeeId,
        row.event.occurredAt.toISOString(),
        row.event.id,
      ]);
      const refs = await this.locationRefs(companyId);
      return {
        data: data.map((row) => ({
          employee: toEmployee(row, refs),
          event: row.event,
          nearestLocation:
            row.event.nearestLocationId === null
              ? null
              : (refs.get(row.event.nearestLocationId) ?? null),
          voided: row.voided,
        })),
        nextCursor,
      };
    });
  }

  /** How many rows the view has with these filters (the export limit). */
  async count(companyId: string, view: ReportView, filters: ReportFilters): Promise<number> {
    this.checkPeriod(view, filters);
    return this.db.withTenant(companyId, async (tx) => {
      const [row] =
        view === 'recap'
          ? await tx
              .select({ total: count() })
              .from(employees)
              .innerJoin(users, eq(users.id, employees.userId))
              .where(and(...this.employeeConditions(companyId, filters)))
          : view === 'daily'
            ? await tx
                .select({ total: count() })
                .from(attendanceDays)
                .innerJoin(
                  employees,
                  employeeJoin(attendanceDays.companyId, attendanceDays.employeeId),
                )
                .innerJoin(users, eq(users.id, employees.userId))
                .where(and(...this.dailyConditions(companyId, filters)))
            : await tx
                .select({ total: count() })
                .from(attendanceEvents)
                .innerJoin(
                  employees,
                  employeeJoin(attendanceEvents.companyId, attendanceEvents.employeeId),
                )
                .innerJoin(users, eq(users.id, employees.userId))
                .where(and(...this.eventConditions(companyId, filters)));
      return row?.total ?? 0;
    });
  }

  /** Every row of a view, for an export. Check the count first. */
  async all<T>(read: (page: ReportPage) => Promise<Page<T>>): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await read({ limit: EXPORT_BATCH, cursor });
      rows.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return rows;
  }

  private employeeConditions(companyId: string, filters: ReportFilters): (SQL | undefined)[] {
    const needle = filters.q?.trim();
    return [
      eq(employees.companyId, companyId),
      lte(employees.joinDate, filters.to),
      or(isNull(employees.endDate), gte(employees.endDate, filters.from)),
      filters.departmentId === undefined
        ? undefined
        : eq(employees.departmentId, filters.departmentId),
      filters.workLocationId === undefined
        ? undefined
        : eq(employees.workLocationId, filters.workLocationId),
      filters.employmentType === undefined
        ? undefined
        : eq(employees.employmentType, filters.employmentType),
      filters.workArrangement === undefined
        ? undefined
        : eq(employees.workArrangement, filters.workArrangement),
      needle === undefined || needle === ''
        ? undefined
        : or(
            ilike(users.fullName, `%${escapeLike(needle)}%`),
            ilike(employees.employeeNo, `%${escapeLike(needle)}%`),
          ),
    ];
  }

  private dailyConditions(companyId: string, filters: ReportFilters): (SQL | undefined)[] {
    return [
      eq(attendanceDays.companyId, companyId),
      gte(attendanceDays.localDate, filters.from),
      lte(attendanceDays.localDate, filters.to),
      filters.status === undefined ? undefined : eq(attendanceDays.status, filters.status),
      ...this.employeeConditions(companyId, filters),
    ];
  }

  private eventConditions(companyId: string, filters: ReportFilters): (SQL | undefined)[] {
    const flags = filters.flags ?? [];
    return [
      eq(attendanceEvents.companyId, companyId),
      gte(attendanceEvents.localDate, filters.from),
      lte(attendanceEvents.localDate, filters.to),
      flags.length === 0
        ? undefined
        : sql`${attendanceEvents.flags} && array[${sql.join(
            flags.map((flag) => sql`${flag}`),
            sql`, `,
          )}]::text[]`,
      filters.includeVoided === true ? undefined : sql`not ${eventVoided}`,
      ...this.employeeConditions(companyId, filters),
    ];
  }

  private async recapRows(
    tx: Transaction,
    companyId: string,
    filters: ReportFilters,
    rows: readonly EmployeeColumns[],
  ): Promise<RecapRow[]> {
    if (rows.length === 0) {
      return [];
    }
    const ids = rows.map((row) => row.employeeId);
    const today = await this.timezone.companyToday(companyId);
    const days = await tx
      .select({
        employeeId: attendanceDays.employeeId,
        date: attendanceDays.localDate,
        status: attendanceDays.status,
        expected: attendanceDays.expected,
        lateMinutes: attendanceDays.lateMinutes,
        earlyOutMinutes: attendanceDays.earlyOutMinutes,
        shortMinutes: attendanceDays.shortMinutes,
        workedMinutes: attendanceDays.workedMinutes,
        leavePortion: attendanceDays.leavePortion,
      })
      .from(attendanceDays)
      .where(
        and(
          eq(attendanceDays.companyId, companyId),
          inArray(attendanceDays.employeeId, ids),
          gte(attendanceDays.localDate, filters.from),
          lte(attendanceDays.localDate, filters.to),
        ),
      );
    const withFlag = (flag: AttendanceEventFlag) =>
      sql<number>`count(*) filter (where ${attendanceEventsActive.flags} @> array[${flag}]::text[])`.mapWith(
        Number,
      );
    const flagged = await tx
      .select({
        employeeId: attendanceEventsActive.employeeId,
        outsideLocation: withFlag('outside_location'),
        offline: withFlag('offline'),
        lowAccuracy: withFlag('low_accuracy'),
      })
      .from(attendanceEventsActive)
      .where(
        and(
          eq(attendanceEventsActive.companyId, companyId),
          inArray(attendanceEventsActive.employeeId, ids),
          gte(attendanceEventsActive.localDate, filters.from),
          lte(attendanceEventsActive.localDate, filters.to),
        ),
      )
      .groupBy(attendanceEventsActive.employeeId);
    // ATT-12: the days with an approved correction (self or HR).
    const corrected = await tx
      .select({
        employeeId: attendanceCorrections.employeeId,
        days: sql<number>`count(distinct ${attendanceCorrections.localDate})`.mapWith(Number),
      })
      .from(attendanceCorrections)
      .where(
        and(
          eq(attendanceCorrections.companyId, companyId),
          inArray(attendanceCorrections.employeeId, ids),
          eq(attendanceCorrections.status, 'approved'),
          gte(attendanceCorrections.localDate, filters.from),
          lte(attendanceCorrections.localDate, filters.to),
        ),
      )
      .groupBy(attendanceCorrections.employeeId);
    const daysOf = Map.groupBy(days, (day) => day.employeeId);
    const flaggedOf = new Map(flagged.map((row) => [row.employeeId, row]));
    const correctedOf = new Map(corrected.map((row) => [row.employeeId, row.days]));
    const refs = await this.locationRefs(companyId);
    return rows.map((row) => {
      const flags = flaggedOf.get(row.employeeId);
      return {
        employee: toEmployee(row, refs),
        ...recapOf(daysOf.get(row.employeeId) ?? [], today),
        correctedDays: correctedOf.get(row.employeeId) ?? 0,
        flaggedEvents: {
          outsideLocation: flags?.outsideLocation ?? 0,
          offline: flags?.offline ?? 0,
          lowAccuracy: flags?.lowAccuracy ?? 0,
        },
      };
    });
  }

  private async dailyRows(
    tx: Transaction,
    companyId: string,
    rows: readonly (EmployeeColumns & { day: AttendanceDayRow })[],
  ): Promise<DailyRow[]> {
    if (rows.length === 0) {
      return [];
    }
    const dates = rows.map((row) => row.day.localDate).sort();
    const events = await tx
      .select()
      .from(attendanceEventsActive)
      .where(
        and(
          eq(attendanceEventsActive.companyId, companyId),
          inArray(attendanceEventsActive.employeeId, [
            ...new Set(rows.map((row) => row.employeeId)),
          ]),
          gte(attendanceEventsActive.localDate, dates[0] ?? ''),
          lte(attendanceEventsActive.localDate, dates.at(-1) ?? ''),
        ),
      );
    const byMoment = new Map(
      events.map((event) => [
        `${event.employeeId}|${event.localDate}|${event.kind}|${event.occurredAt.getTime()}`,
        event,
      ]),
    );
    const entries = await this.leaveDays.approvedDays({
      companyId,
      employeeIds: [...new Set(rows.map((row) => row.employeeId))],
      from: dates[0] ?? '',
      to: dates.at(-1) ?? '',
    });
    const approved = leaveByDay(entries);
    const refs = await this.locationRefs(companyId);
    const placeOf = (
      row: EmployeeColumns & { day: AttendanceDayRow },
      kind: 'in' | 'out',
      at: Date | null,
    ): ReportPlace | null => {
      const event =
        at === null
          ? undefined
          : byMoment.get(`${row.employeeId}|${row.day.localDate}|${kind}|${at.getTime()}`);
      return event === undefined ? null : placeOfEvent(event, refs);
    };
    return rows.map((row) => ({
      employee: toEmployee(row, refs),
      day: row.day,
      leave: viewLeave(
        row.day,
        approved.get(leaveKey(row.employeeId, row.day.localDate)) ?? null,
        entries,
      ),
      firstInPlace: placeOf(row, 'in', row.day.firstInAt),
      lastOutPlace: placeOf(row, 'out', row.day.lastOutAt),
    }));
  }

  private async locationRefs(companyId: string): Promise<Map<string, Ref>> {
    return new Map((await this.locations.codes(companyId)).map((ref) => [ref.id, ref]));
  }
}

function departmentJoin(): SQL | undefined {
  return and(
    eq(departments.companyId, employees.companyId),
    eq(departments.id, employees.departmentId),
  );
}

function employeeJoin(
  companyId: typeof attendanceDays.companyId | typeof attendanceEvents.companyId,
  employeeId: typeof attendanceDays.employeeId | typeof attendanceEvents.employeeId,
): SQL | undefined {
  return and(eq(employees.companyId, companyId), eq(employees.id, employeeId));
}

function toEmployee(row: EmployeeColumns, refs: ReadonlyMap<string, Ref>): ReportEmployee {
  return {
    employeeId: row.employeeId,
    employeeNo: row.employeeNo,
    fullName: row.fullName,
    department:
      row.departmentId === null || row.departmentCode === null || row.departmentName === null
        ? null
        : {
            id: row.departmentId,
            code: row.departmentCode,
            name: row.departmentName,
            archived: row.departmentArchivedAt !== null,
          },
    workLocation: row.workLocationId === null ? null : (refs.get(row.workLocationId) ?? null),
    employmentType: row.employmentType,
    workArrangement: row.workArrangement,
    joinDate: row.joinDate,
    endDate: row.endDate,
  };
}

/** The place of a clock event, without coordinates. */
export function placeOfEvent(
  event: AttendanceEventRow,
  refs: ReadonlyMap<string, Ref>,
): ReportPlace {
  return {
    nearestLocation:
      event.nearestLocationId === null ? null : (refs.get(event.nearestLocationId) ?? null),
    withinLocation: event.withinLocation,
    distanceM: event.distanceM,
    address: event.address,
  };
}

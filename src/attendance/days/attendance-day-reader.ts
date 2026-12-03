import { Injectable } from '@nestjs/common';
import { and, eq, gte, lte } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import {
  type AttendanceDayFlag,
  type AttendanceDayRow,
  type AttendanceDayStatus,
  attendanceDays,
  type EmployeeRow,
  type ScheduleSnapshot,
  type Timezone,
} from '../../db/schema';
import { ClockService, type EventView } from '../clock/clock.service';
import { HolidayCalendar } from '../holidays/holiday-calendar';
import type { CalendarEntry } from '../holidays/holiday-rules';
import {
  type DayLeave,
  type LeaveDayEntry,
  LeaveDays,
  leaveByDay,
  leaveKey,
  viewLeave,
} from '../leave/leave-days';
import {
  type MonthSummary,
  monthBounds,
  monthDates,
  monthSummary,
} from '../my/my-attendance-rules';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import { ScheduleResolver } from '../schedules/schedule-resolver';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { localDateOf } from '../time/local-time';
import { snapshotOf } from './day-rules';

/** One attendance day as the views show it: a stored row, or built from the resolvers. */
export interface DayView {
  readonly date: string;
  readonly timezone: Timezone;
  /** `null` for future days and days without a row yet: they carry only the plan. */
  readonly status: AttendanceDayStatus | null;
  readonly expected: boolean;
  readonly workingDay: boolean;
  readonly holiday: CalendarEntry | null;
  readonly schedule: ScheduleSnapshot | null;
  readonly firstInAt: Date | null;
  readonly lastOutAt: Date | null;
  readonly presenceMinutes: number;
  readonly workedMinutes: number;
  readonly lateMinutes: number;
  readonly earlyOutMinutes: number;
  readonly shortMinutes: number;
  readonly eventCount: number;
  readonly flags: AttendanceDayFlag[];
  /** The day's approved leave (ATT-13). */
  readonly leave: DayLeave | null;
}

export interface MonthView {
  readonly month: string;
  readonly timezone: Timezone;
  readonly attendanceStartDate: string;
  readonly employment: { readonly joinDate: string; readonly endDate: string | null };
  readonly summary: MonthSummary;
  readonly days: DayView[];
}

/**
 * Reads attendance days for the views (ATT-08, and ATT-09 for a team): a month with its summary, and
 * one day with its events. Stored rows are shown as they are; future days and days without a row
 * are built from the schedule and holiday resolvers and the approved leave (ATT-13), with no
 * status, except `on_leave` for a full-day leave (the computation always gives it). Every read runs
 * in the company's tenant context.
 */
@Injectable()
export class AttendanceDayReader {
  constructor(
    private readonly db: DbContext,
    private readonly timezone: AttendanceTimezone,
    private readonly policies: AttendancePolicyService,
    private readonly resolver: ScheduleResolver,
    private readonly calendar: HolidayCalendar,
    private readonly clock: ClockService,
    private readonly leaveDays: LeaveDays,
  ) {}

  /** The employee's current month in their attendance timezone (`YYYY-MM`). */
  async currentMonth(companyId: string, employee: EmployeeRow, now: Date = new Date()) {
    return localDateOf(await this.timezone.of(companyId, employee), now).slice(0, 7);
  }

  async month(
    companyId: string,
    employee: EmployeeRow,
    month: string,
    now: Date = new Date(),
  ): Promise<MonthView> {
    const zone = await this.timezone.of(companyId, employee);
    const policy = await this.policies.policyOf(companyId);
    const { from, to } = monthBounds(month);
    const rows = await this.rows(companyId, employee.id, from, to);
    const byDate = new Map(rows.map((row) => [row.localDate, row]));
    const dates = monthDates(month, employee, policy.attendanceStartDate, new Set(byDate.keys()));
    const holidays = await this.holidaysByDate(companyId, from, to);
    const scheduleOn = await this.resolver.timeline(companyId, employee.id, from, to);
    const entries = await this.leaveEntries(companyId, employee.id, from, to);
    const approved = leaveByDay(entries);
    const today = localDateOf(zone, now);
    const days = dates.map((date) => {
      const row = byDate.get(date);
      const holiday = holidays.get(date) ?? null;
      const leave = viewLeave(row, approved.get(leaveKey(employee.id, date)) ?? null, entries);
      if (row !== undefined) {
        return fromRow(row, holiday, leave);
      }
      const resolved = scheduleOn(date);
      return planned(
        date,
        zone,
        resolved === null ? null : snapshotOf(resolved, date),
        holiday,
        leave,
      );
    });
    return {
      month,
      timezone: zone,
      attendanceStartDate: policy.attendanceStartDate,
      employment: { joinDate: employee.joinDate, endDate: employee.endDate },
      summary: monthSummary(
        days.map((day) => ({
          date: day.date,
          status: day.status,
          expected: day.expected,
          workingDay: day.workingDay,
          holidayId: day.holiday?.id ?? null,
          workedMinutes: day.workedMinutes,
          lateMinutes: day.lateMinutes,
          earlyOutMinutes: day.earlyOutMinutes,
          leavePortion: day.leave?.portion ?? null,
        })),
        today,
      ),
      days,
    };
  }

  /**
   * One day with its events (own coordinates included), or `undefined` for a date outside the
   * employment.
   */
  async day(
    companyId: string,
    employee: EmployeeRow,
    date: string,
  ): Promise<{ day: DayView; events: EventView[] } | undefined> {
    if (date < employee.joinDate || (employee.endDate !== null && date > employee.endDate)) {
      return undefined;
    }
    const [row] = await this.rows(companyId, employee.id, date, date);
    const holiday = (await this.holidaysByDate(companyId, date, date)).get(date) ?? null;
    const entries = await this.leaveEntries(companyId, employee.id, date, date);
    const leave = viewLeave(
      row,
      leaveByDay(entries).get(leaveKey(employee.id, date)) ?? null,
      entries,
    );
    let day: DayView;
    if (row !== undefined) {
      day = fromRow(row, holiday, leave);
    } else {
      const resolved = await this.resolver.scheduleFor(companyId, employee.id, date);
      day = planned(
        date,
        await this.timezone.of(companyId, employee),
        resolved === null ? null : snapshotOf(resolved, date),
        holiday,
        leave,
      );
    }
    return { day, events: await this.clock.eventsOn(companyId, employee.id, date) };
  }

  private leaveEntries(
    companyId: string,
    employeeId: string,
    from: string,
    to: string,
  ): Promise<LeaveDayEntry[]> {
    return this.db.withTenant(companyId, () =>
      this.leaveDays.approvedDays({ companyId, employeeIds: [employeeId], from, to }),
    );
  }

  private async rows(
    companyId: string,
    employeeId: string,
    from: string,
    to: string,
  ): Promise<AttendanceDayRow[]> {
    return this.db.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(attendanceDays)
        .where(
          and(
            eq(attendanceDays.companyId, companyId),
            eq(attendanceDays.employeeId, employeeId),
            gte(attendanceDays.localDate, from),
            lte(attendanceDays.localDate, to),
          ),
        ),
    );
  }

  /** The observed holiday of each date (group holidays first). */
  private async holidaysByDate(
    companyId: string,
    from: string,
    to: string,
  ): Promise<Map<string, CalendarEntry>> {
    const map = new Map<string, CalendarEntry>();
    for (const entry of await this.calendar.observedBetween(companyId, from, to)) {
      if (!map.has(entry.date)) {
        map.set(entry.date, entry);
      }
    }
    return map;
  }
}

function fromRow(
  row: AttendanceDayRow,
  holiday: CalendarEntry | null,
  leave: DayLeave | null,
): DayView {
  return {
    date: row.localDate,
    timezone: row.timezone,
    status: row.status,
    expected: row.expected,
    workingDay: row.scheduleSnapshot?.day.working === true,
    holiday,
    schedule: row.scheduleSnapshot,
    firstInAt: row.firstInAt,
    lastOutAt: row.lastOutAt,
    presenceMinutes: row.presenceMinutes,
    workedMinutes: row.workedMinutes,
    lateMinutes: row.lateMinutes,
    earlyOutMinutes: row.earlyOutMinutes,
    shortMinutes: row.shortMinutes,
    eventCount: row.eventCount,
    flags: row.flags,
    leave,
  };
}

/**
 * A day without a row: only the plan (expected, the holiday, a day off, the leave), no status; a
 * full-day leave is `on_leave` and not expected whatever happens on the day (ATT-13).
 */
function planned(
  date: string,
  timezone: Timezone,
  schedule: ScheduleSnapshot | null,
  holiday: CalendarEntry | null,
  leave: DayLeave | null,
): DayView {
  const workingDay = schedule?.day.working === true;
  const fullDayLeave = leave?.portion === 'full';
  return {
    date,
    timezone,
    status: fullDayLeave ? 'on_leave' : null,
    expected: workingDay && holiday === null && !fullDayLeave,
    workingDay,
    holiday,
    schedule,
    firstInAt: null,
    lastOutAt: null,
    presenceMinutes: 0,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyOutMinutes: 0,
    shortMinutes: 0,
    eventCount: 0,
    flags: [],
    leave,
  };
}

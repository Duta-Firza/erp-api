import type { HalfDayPart, LeaveCounting, LeaveDayPortion, LeaveYearBasis } from '../../db/schema';
import { leaveYearOf } from '../policies/policy-rules';

/** One date of the working calendar (ATT-13 `WorkingCalendar`). */
export interface CalendarDay {
  readonly date: string;
  readonly inEmployment: boolean;
  readonly scheduleWorking: boolean;
  readonly holiday: { readonly name: string } | null;
}

export type DayReason =
  | 'counted'
  | 'day_off'
  | 'holiday'
  | 'outside_employment'
  | 'before_start_date';

export interface CountedDay {
  readonly date: string;
  readonly counted: boolean;
  readonly amount: number;
  readonly portion: LeaveDayPortion | null;
  readonly reason: DayReason;
  readonly holidayName: string | null;
  readonly periodStart: string;
  readonly periodEnd: string;
}

/**
 * Counts a request's dates (LEV-04): working-day types count the working days of the schedule
 * that are not observed holidays; calendar-day types count every date; dates outside the
 * employment or before the leave start date never count. A half day counts 0.5. Shared by the
 * preview, the submission, the approval and the recounts.
 */
export function countDays(input: {
  readonly counting: LeaveCounting;
  readonly halfDayPart: HalfDayPart | null;
  readonly leaveStartDate: string;
  readonly basis: LeaveYearBasis;
  readonly joinDate: string;
  readonly calendar: readonly CalendarDay[];
}): CountedDay[] {
  return input.calendar.map((day) => {
    const year = leaveYearOf(day.date, input.basis, input.joinDate);
    const base = {
      date: day.date,
      holidayName: day.holiday?.name ?? null,
      periodStart: year.start,
      periodEnd: year.end,
    };
    let reason: DayReason;
    if (!day.inEmployment) {
      reason = 'outside_employment';
    } else if (day.date < input.leaveStartDate) {
      reason = 'before_start_date';
    } else if (input.counting === 'calendar_days') {
      reason = 'counted';
    } else if (day.holiday !== null) {
      reason = 'holiday';
    } else if (!day.scheduleWorking) {
      reason = 'day_off';
    } else {
      reason = 'counted';
    }
    if (reason !== 'counted') {
      return { ...base, counted: false, amount: 0, portion: null, reason };
    }
    const half = input.halfDayPart !== null && input.calendar.length === 1;
    return {
      ...base,
      counted: true,
      amount: half ? 0.5 : 1,
      portion: half ? (input.halfDayPart ?? 'first_half') : 'full',
      reason,
    };
  });
}

/** The counted days by leave year: `{ periodStart, periodEnd, days }`. */
export function daysByPeriod(
  days: readonly Pick<CountedDay, 'counted' | 'amount' | 'periodStart' | 'periodEnd'>[],
) {
  const periods = new Map<string, { periodStart: string; periodEnd: string; days: number }>();
  for (const day of days.filter((item) => item.counted)) {
    const item = periods.get(day.periodStart) ?? {
      periodStart: day.periodStart,
      periodEnd: day.periodEnd,
      days: 0,
    };
    item.days = Math.round((item.days + day.amount) * 10) / 10;
    periods.set(day.periodStart, item);
  }
  return [...periods.values()].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
}

/** Whether two day portions share a slot (a full day overlaps both halves). */
export function slotsOverlap(a: LeaveDayPortion, b: LeaveDayPortion): boolean {
  return a === 'full' || b === 'full' || a === b;
}

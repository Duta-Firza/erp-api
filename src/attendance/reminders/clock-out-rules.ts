import type { AttendanceLeavePortion, ScheduleSnapshot } from '../../db/schema';
import { halfDayWindow, midpointMinutes } from '../schedules/schedule-rules';
import { addDays, minutesOfTime, zonedInstant } from '../time/local-time';

/** Days off and holidays: the clock-in plus nine hours (ATT-11). */
export const DAY_OFF_SHIFT_MINUTES = 9 * 60;

const MINUTE_MS = 60_000;

/** A day with an open clock-in, as the reminder reads it. */
export interface OpenDay {
  /** The attendance day. */
  readonly date: string;
  readonly timeZone: string;
  readonly expected: boolean;
  readonly schedule: ScheduleSnapshot | null;
  readonly firstInAt: Date;
  /** ATT-13: the day's approved leave. */
  readonly leavePortion: AttendanceLeavePortion | null;
}

/**
 * When the employee was expected to stop (ATT-11): the scheduled end on fixed working days (the
 * next date when the end is not after the start), the first clock-in plus the required minutes and
 * the break on flexible working days, and the first clock-in plus nine hours otherwise (days off,
 * holidays, days without a schedule). A full day of leave follows the day-off rule; a half day
 * measures the half-day window (ATT-13): an afternoon leave ends a fixed day at its midpoint (a
 * morning leave keeps its end), and a flexible day needs half the required minutes.
 */
export function expectedEnd(day: OpenDay): Date {
  const schedule = day.schedule;
  const plus = (minutes: number) => new Date(day.firstInAt.getTime() + minutes * MINUTE_MS);
  if (schedule === null || !day.expected || !schedule.day.working || day.leavePortion === 'full') {
    return plus(DAY_OFF_SHIFT_MINUTES);
  }
  if (schedule.type === 'flexible') {
    const required =
      day.leavePortion === null
        ? schedule.day.requiredMinutes
        : halfDayWindow(schedule.type, schedule.day, day.leavePortion).requiredMinutes;
    return plus((required ?? DAY_OFF_SHIFT_MINUTES) + schedule.breakMinutes);
  }
  const { start, end } = schedule.day;
  if (start === null || end === null) {
    return plus(DAY_OFF_SHIFT_MINUTES);
  }
  // Minutes after the attendance day's midnight: an end not after the start is on the next date.
  const endMinutes =
    day.leavePortion === 'second_half'
      ? (midpointMinutes(schedule.day) ?? minutesOfTime(end))
      : minutesOfTime(end) > minutesOfTime(start)
        ? minutesOfTime(end)
        : minutesOfTime(end) + 24 * 60;
  return zonedInstant(day.date, endMinutes, day.timeZone);
}

/**
 * Whether the reminder is due at `now`: `reminderMinutes` after the expected end, while the
 * clock-in is still open (it closes `maxShiftHours` after the clock-in, ATT-07).
 */
export function reminderDue(
  day: OpenDay & { readonly openInAt: Date },
  reminderMinutes: number,
  maxShiftHours: number,
  now: Date,
): boolean {
  const dueAt = expectedEnd(day).getTime() + reminderMinutes * MINUTE_MS;
  const closesAt = day.openInAt.getTime() + maxShiftHours * 60 * MINUTE_MS;
  return now.getTime() >= dueAt && now.getTime() < closesAt;
}

/**
 * The instant of an HR clock-out (ATT-11): the local `time` on the attendance day, or on the next
 * date when it is not after the open clock-in (a clock-in late in the evening).
 */
export function hrClockOutAt(date: string, time: string, timeZone: string, openInAt: Date): Date {
  const sameDay = zonedInstant(date, minutesOfTime(time), timeZone);
  return sameDay.getTime() > openInAt.getTime()
    ? sameDay
    : zonedInstant(addDays(date, 1), minutesOfTime(time), timeZone);
}

/** Whether an HR clock-out at `at` closes the clock-in: within `maxShiftHours`, not in the future. */
export function hrClockOutValid(
  at: Date,
  openInAt: Date,
  maxShiftHours: number,
  now: Date,
): boolean {
  const length = at.getTime() - openInAt.getTime();
  return length > 0 && length <= maxShiftHours * 60 * MINUTE_MS && at.getTime() <= now.getTime();
}

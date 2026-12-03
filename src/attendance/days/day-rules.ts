import type {
  AttendanceDayFlag,
  AttendanceDayStatus,
  AttendanceEventFlag,
  AttendanceLeavePortion,
  ClockEventKind,
  ScheduleSnapshot,
  Timezone,
} from '../../db/schema';
import type { ResolvedSchedule } from '../schedules/schedule-resolver';
import {
  dayOn,
  earlyOutMinutes,
  halfDayWindow,
  lateMinutes,
  type ScheduleTimingRules,
} from '../schedules/schedule-rules';
import { addDays, zonedInstant } from '../time/local-time';

/** The break is deducted only when the presence is more than this (ATT-07). */
export const BREAK_AFTER_MINUTES = 240;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** One clock event of the day, as the computation sees it. */
export interface DayEvent {
  readonly kind: ClockEventKind;
  readonly occurredAt: Date;
  readonly flags: readonly AttendanceEventFlag[];
}

export interface DayComputationInput {
  /** The attendance day (the events' stored `local_date`). */
  readonly date: string;
  readonly timezone: Timezone;
  readonly now: Date;
  readonly employment: { readonly joinDate: string; readonly endDate: string | null };
  readonly attendanceStartDate: string;
  readonly maxShiftHours: number;
  /** The schedule in force (or the stored snapshot), or `null` without any schedule. */
  readonly schedule: { readonly id: string | null; readonly snapshot: ScheduleSnapshot } | null;
  /** The observed holiday of that date, if any. */
  readonly holidayId: string | null;
  readonly events: readonly DayEvent[];
  /** The approved leave of that date (ATT-13), if any. */
  readonly leave: { readonly requestId: string; readonly portion: AttendanceLeavePortion } | null;
  /** ATT-12: a correction voided some of the day's events (the day gets the `correction` flag). */
  readonly corrected?: boolean;
}

/** The derived columns of an `attendance_days` row. */
export interface ComputedDay {
  readonly expected: boolean;
  readonly scheduleId: string | null;
  readonly scheduleSnapshot: ScheduleSnapshot | null;
  readonly holidayId: string | null;
  readonly status: AttendanceDayStatus;
  readonly firstInAt: Date | null;
  readonly lastOutAt: Date | null;
  readonly presenceMinutes: number;
  readonly workedMinutes: number;
  readonly lateMinutes: number;
  readonly earlyOutMinutes: number;
  readonly shortMinutes: number;
  readonly eventCount: number;
  readonly flags: AttendanceDayFlag[];
  readonly leaveRequestId: string | null;
  readonly leavePortion: AttendanceLeavePortion | null;
}

/** The snapshot of a resolved schedule's day (ATT-07). */
export function snapshotOf(resolved: ResolvedSchedule, date: string): ScheduleSnapshot {
  return {
    type: resolved.schedule.type,
    day: dayOn(resolved.week, date),
    breakMinutes: resolved.schedule.breakMinutes,
    lateGraceMinutes: resolved.schedule.lateGraceMinutes,
    earlyOutGraceMinutes: resolved.schedule.earlyOutGraceMinutes,
  };
}

/** Whether the local day is over: its local midnight has passed. */
export function dayClosed(date: string, timezone: Timezone, now: Date): boolean {
  return now >= zonedInstant(addDays(date, 1), 0, timezone);
}

/** Minutes from the local start of `date` to `instant` (more than 1440 after midnight). */
function minutesIntoDay(date: string, timezone: Timezone, instant: Date): number {
  return Math.floor((instant.getTime() - zonedInstant(date, 0, timezone).getTime()) / MINUTE_MS);
}

/**
 * Computes one attendance day (ATT-07), or `null` when the day gets no row: outside the
 * employment, or before the company's `attendance_start_date` without clock events.
 *
 * - Closed in/out pairs make the presence; an `in` without an `out` adds nothing. The status is
 *   `open` while the last clock-in is younger than `maxShiftHours`, `incomplete` when a clock-in was
 *   never closed, and `present` with closed pairs only.
 * - Without a clock-in: `pending` or `absent` (after local midnight) on expected days, `holiday` for an
 *   observed holiday on a working day, `day_off` otherwise.
 * - Lateness and early leave apply to expected days only, with the ATT-02 thresholds; short minutes
 *   to present flexible days. The break is deducted once when the presence is over 4 hours. Minutes
 *   are whole, rounded down.
 * - Approved leave (ATT-13): a full-day leave makes the day `on_leave`, not expected, without late,
 *   early-out or short minutes, on any date (weekends and holidays of a calendar-day leave
 *   included); its clock events still count into the presence and add the flag `clocked_on_leave`.
 *   A half-day leave keeps the status and `expected` of the ATT-07 rules and measures the day
 *   against the half-day window (`halfDayWindow`).
 * - Corrections (ATT-12): `events` are the active ones (voided events are left out). The day gets
 *   the `correction` flag from its correction events, or `corrected` when only voids changed it.
 */
export function computeDay(input: DayComputationInput): ComputedDay | null {
  const { date, employment } = input;
  if (date < employment.joinDate || (employment.endDate !== null && date > employment.endDate)) {
    return null;
  }
  const events = [...input.events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  const clockedIn = events.some((event) => event.kind === 'in');
  if (date < input.attendanceStartDate && events.length === 0) {
    return null;
  }

  const snapshot = input.schedule?.snapshot ?? null;
  const workingDay = snapshot?.day.working === true;
  const leave = input.leave;
  const fullDayLeave = leave?.portion === 'full';
  const halfDayLeave = leave !== null && leave.portion !== 'full' ? leave.portion : null;
  const expected = workingDay && input.holidayId === null && !fullDayLeave;

  let presenceMs = 0;
  let closedPairs = 0;
  let pendingIn: Date | null = null;
  let unclosed = false;
  for (const event of events) {
    if (event.kind === 'in') {
      if (pendingIn !== null) {
        unclosed = true;
      }
      pendingIn = event.occurredAt;
    } else if (pendingIn !== null) {
      presenceMs += event.occurredAt.getTime() - pendingIn.getTime();
      closedPairs += 1;
      pendingIn = null;
    }
  }
  const open =
    pendingIn !== null && input.now.getTime() - pendingIn.getTime() < input.maxShiftHours * HOUR_MS;
  if (pendingIn !== null && !open) {
    unclosed = true;
  }

  let status: AttendanceDayStatus;
  if (fullDayLeave) {
    status = 'on_leave';
  } else if (clockedIn) {
    status = open ? 'open' : unclosed || closedPairs === 0 ? 'incomplete' : 'present';
  } else if (expected) {
    status = dayClosed(date, input.timezone, input.now) ? 'absent' : 'pending';
  } else if (workingDay && input.holidayId !== null) {
    status = 'holiday';
  } else {
    status = 'day_off';
  }

  const firstInAt = events.find((event) => event.kind === 'in')?.occurredAt ?? null;
  const lastOutAt = events.findLast((event) => event.kind === 'out')?.occurredAt ?? null;
  const presenceMinutes = Math.floor(presenceMs / MINUTE_MS);
  const breakMinutes = snapshot?.breakMinutes ?? 0;
  const workedMinutes =
    presenceMinutes > BREAK_AFTER_MINUTES
      ? Math.max(0, presenceMinutes - breakMinutes)
      : presenceMinutes;

  let late = 0;
  let earlyOut = 0;
  let short = 0;
  if (expected && snapshot !== null) {
    const rules: ScheduleTimingRules = {
      type: snapshot.type,
      breakMinutes: snapshot.breakMinutes,
      lateGraceMinutes: snapshot.lateGraceMinutes,
      earlyOutGraceMinutes: snapshot.earlyOutGraceMinutes,
    };
    const day =
      halfDayLeave === null
        ? snapshot.day
        : halfDayWindow(snapshot.type, snapshot.day, halfDayLeave);
    if (firstInAt !== null) {
      late = lateMinutes(rules, day, minutesIntoDay(date, input.timezone, firstInAt));
    }
    if (status === 'present' && lastOutAt !== null) {
      earlyOut = earlyOutMinutes(rules, day, minutesIntoDay(date, input.timezone, lastOutAt));
    }
    if (status === 'present' && snapshot.type === 'flexible') {
      short = Math.max(0, (day.requiredMinutes ?? 0) - workedMinutes);
    }
  }

  const flags: AttendanceDayFlag[] = [...new Set(events.flatMap((event) => event.flags))].sort();
  if (fullDayLeave && events.length > 0) {
    flags.push('clocked_on_leave');
  }
  if (input.corrected === true && !flags.includes('correction')) {
    flags.push('correction');
  }
  flags.sort();
  return {
    expected,
    scheduleId: input.schedule?.id ?? null,
    scheduleSnapshot: snapshot,
    holidayId: input.holidayId,
    status,
    firstInAt,
    lastOutAt,
    presenceMinutes,
    workedMinutes,
    lateMinutes: late,
    earlyOutMinutes: earlyOut,
    shortMinutes: short,
    eventCount: events.length,
    flags,
    leaveRequestId: leave?.requestId ?? null,
    leavePortion: leave?.portion ?? null,
  };
}

import type { AttendanceDayStatus, AttendanceLeavePortion } from '../../db/schema';
import { leaveAmount } from '../leave/leave-days';
import { addDays, datesBetween } from '../time/local-time';

/** One day of "My attendance" (ATT-08), from a stored row or built from the resolvers. */
export interface MonthDay {
  readonly date: string;
  /** `null` for future days and days without a row yet. */
  readonly status: AttendanceDayStatus | null;
  readonly expected: boolean;
  /** The schedule makes it a working day. */
  readonly workingDay: boolean;
  readonly holidayId: string | null;
  readonly workedMinutes: number;
  readonly lateMinutes: number;
  readonly earlyOutMinutes: number;
  /** The day's approved leave (ATT-13). */
  readonly leavePortion: AttendanceLeavePortion | null;
}

/** The monthly summary tiles (ATT-08), for the month up to today. */
export interface MonthSummary {
  /** Hadir: present, open and incomplete days. */
  readonly presentDays: number;
  /** Terlambat: days and total minutes. */
  readonly lateDays: number;
  readonly lateMinutes: number;
  /** Pulang cepat. */
  readonly earlyOutDays: number;
  /** Tidak hadir. */
  readonly absentDays: number;
  /** Tidak lengkap. */
  readonly incompleteDays: number;
  /** Total jam kerja, in minutes. */
  readonly workedMinutes: number;
  /** Libur: observed holidays on working days. */
  readonly holidayDays: number;
  /** Cuti (ATT-13): a full day of leave counts 1, a half day 0.5. */
  readonly onLeaveDays: number;
}

const PRESENT: readonly AttendanceDayStatus[] = ['present', 'open', 'incomplete'];

/** The summary of a month's days up to (and including) `today`; later days are left out. */
export function monthSummary(days: readonly MonthDay[], today: string): MonthSummary {
  const past = days.filter((day) => day.date <= today);
  const count = (test: (day: MonthDay) => boolean) => past.filter(test).length;
  return {
    presentDays: count((day) => day.status !== null && PRESENT.includes(day.status)),
    lateDays: count((day) => day.lateMinutes > 0),
    lateMinutes: past.reduce((sum, day) => sum + day.lateMinutes, 0),
    earlyOutDays: count((day) => day.earlyOutMinutes > 0),
    absentDays: count((day) => day.status === 'absent'),
    incompleteDays: count((day) => day.status === 'incomplete'),
    workedMinutes: past.reduce((sum, day) => sum + day.workedMinutes, 0),
    holidayDays: count((day) => day.holidayId !== null && day.workingDay),
    onLeaveDays: past.reduce((sum, day) => sum + leaveAmount(day.leavePortion), 0),
  };
}

/** The first and last date of a `YYYY-MM` month. */
export function monthBounds(month: string): { from: string; to: string } {
  const from = `${month}-01`;
  const [year, number] = month.split('-').map(Number);
  const next =
    (number ?? 1) === 12
      ? `${(year ?? 0) + 1}-01-01`
      : `${year}-${String((number ?? 1) + 1).padStart(2, '0')}-01`;
  return { from, to: addDays(next, -1) };
}

/**
 * The dates "My attendance" shows for a month (ATT-08): dates inside the employment, from the
 * attendance start date on, plus earlier dates that have a row (days with clock events).
 */
export function monthDates(
  month: string,
  employment: { readonly joinDate: string; readonly endDate: string | null },
  attendanceStartDate: string,
  datesWithRows: ReadonlySet<string>,
): string[] {
  const { from, to } = monthBounds(month);
  return datesBetween(from, to).filter(
    (date) =>
      date >= employment.joinDate &&
      (employment.endDate === null || date <= employment.endDate) &&
      (date >= attendanceStartDate || datesWithRows.has(date)),
  );
}

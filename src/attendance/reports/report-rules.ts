import type { AttendanceDayStatus } from '../../db/schema';
import { addDays, daysBetween } from '../time/local-time';

/** The three report views (ATT-10): one row per employee, per employee and day, per clock event. */
export const REPORT_VIEWS = ['recap', 'daily', 'events'] as const;
export type ReportView = (typeof REPORT_VIEWS)[number];

export const EXPORT_FORMATS = ['xlsx', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Rows per page on screen. */
export const REPORT_PAGE_SIZE = 50;
/** An export larger than this answers `422 EXPORT_TOO_LARGE`. */
export const MAX_EXPORT_ROWS = 100_000;
/** The recap covers at most three calendar months; the daily and events views 31 days. */
export const MAX_RECAP_MONTHS = 3;
export const MAX_DETAIL_DAYS = 31;

/** `date` plus `months` calendar months, clamped to the end of a shorter month. */
export function addMonths(date: string, months: number): string {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const index = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(index / 12);
  const targetMonth = (index % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return `${pad(targetYear, 4)}-${pad(targetMonth)}-${pad(Math.min(day, lastDay))}`;
}

/** What is wrong with a report period, if anything. */
export function periodProblem(
  view: ReportView,
  from: string,
  to: string,
): 'DATE_RANGE_INVALID' | 'DATE_RANGE_TOO_LONG' | null {
  if (from > to) {
    return 'DATE_RANGE_INVALID';
  }
  const tooLong =
    view === 'recap'
      ? to >= addMonths(from, MAX_RECAP_MONTHS)
      : daysBetween(from, to) + 1 > MAX_DETAIL_DAYS;
  return tooLong ? 'DATE_RANGE_TOO_LONG' : null;
}

/** The period part of an export file name: `2026-12` for a whole month, else `from_to`. */
export function periodLabel(from: string, to: string): string {
  return from.endsWith('-01') && to === addDays(addMonths(from, 1), -1)
    ? from.slice(0, 7)
    : `${from}_${to}`;
}

/** One stored day, as the recap reads it. */
export interface RecapDay {
  readonly date: string;
  readonly status: AttendanceDayStatus;
  readonly expected: boolean;
  readonly lateMinutes: number;
  readonly earlyOutMinutes: number;
  readonly shortMinutes: number;
  readonly workedMinutes: number;
}

/** The recap of one employee over the period (ATT-10). */
export interface RecapTotals {
  /** Expected working days up to today. */
  readonly expectedDays: number;
  /** Present, open and incomplete days (as "Hadir" in ATT-08). */
  readonly presentDays: number;
  readonly lateDays: number;
  readonly lateMinutes: number;
  readonly earlyOutDays: number;
  readonly earlyOutMinutes: number;
  /** Flexible days short of the required minutes. */
  readonly shortDays: number;
  readonly shortMinutes: number;
  readonly absentDays: number;
  readonly incompleteDays: number;
  /** Observed holidays on working days. */
  readonly holidayDays: number;
  /** ATT-13; zero until leave exists. */
  readonly onLeaveDays: number;
  readonly workedMinutes: number;
}

const PRESENT: readonly AttendanceDayStatus[] = ['present', 'open', 'incomplete'];

/** Adds up the stored days of one employee up to (and including) `today`. */
export function recapOf(days: readonly RecapDay[], today: string): RecapTotals {
  const past = days.filter((day) => day.date <= today);
  const count = (test: (day: RecapDay) => boolean) => past.filter(test).length;
  const sum = (pick: (day: RecapDay) => number) =>
    past.reduce((total, day) => total + pick(day), 0);
  return {
    expectedDays: count((day) => day.expected),
    presentDays: count((day) => PRESENT.includes(day.status)),
    lateDays: count((day) => day.lateMinutes > 0),
    lateMinutes: sum((day) => day.lateMinutes),
    earlyOutDays: count((day) => day.earlyOutMinutes > 0),
    earlyOutMinutes: sum((day) => day.earlyOutMinutes),
    shortDays: count((day) => day.shortMinutes > 0),
    shortMinutes: sum((day) => day.shortMinutes),
    absentDays: count((day) => day.status === 'absent'),
    incompleteDays: count((day) => day.status === 'incomplete'),
    holidayDays: count((day) => day.status === 'holiday'),
    onLeaveDays: count((day) => day.status === 'on_leave'),
    workedMinutes: sum((day) => day.workedMinutes),
  };
}

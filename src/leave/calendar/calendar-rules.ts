import { daysBetween } from '../../attendance/time/local-time';
import type { LeaveColor, LeaveDayPortion } from '../../db/schema';

/** At most six weeks per call (LEV-07): enough for a month grid. */
export const MAX_CALENDAR_DAYS = 42;

/** Why a range cannot be shown, or null. */
export function calendarRangeProblem(
  from: string,
  to: string,
): 'DATE_RANGE_INVALID' | 'DATE_RANGE_TOO_LONG' | null {
  if (to < from) {
    return 'DATE_RANGE_INVALID';
  }
  return daysBetween(from, to) + 1 > MAX_CALENDAR_DAYS ? 'DATE_RANGE_TOO_LONG' : null;
}

/** One person off on one date. */
export interface CalendarEntry {
  readonly date: string;
  readonly employee: {
    readonly id: string;
    readonly fullName: string;
    readonly avatarUrl: string | null;
    readonly positionTitle: string | null;
  };
  readonly leaveType: { readonly id: string; readonly name: string; readonly color: LeaveColor };
  readonly portion: LeaveDayPortion;
  readonly status: 'pending' | 'approved';
  readonly requestId: string;
  /** Whether the viewer may open the request's detail (`GET /leave-requests/{id}`). */
  readonly canOpen: boolean;
}

const PORTION_ORDER: Readonly<Record<LeaveDayPortion, number>> = {
  full: 0,
  first_half: 1,
  second_half: 2,
};

/**
 * The days with leave, oldest first, each with its entries ordered by name, then the full day
 * before the morning and the afternoon. Days without leave are left out.
 */
export function calendarDays(
  entries: readonly CalendarEntry[],
): { date: string; entries: Omit<CalendarEntry, 'date'>[] }[] {
  const byDate = new Map<string, CalendarEntry[]>();
  for (const entry of entries) {
    byDate.set(entry.date, [...(byDate.get(entry.date) ?? []), entry]);
  }
  return [...byDate.keys()].sort().map((date) => ({
    date,
    entries: (byDate.get(date) ?? [])
      .sort(
        (a, b) =>
          a.employee.fullName.localeCompare(b.employee.fullName) ||
          a.employee.id.localeCompare(b.employee.id) ||
          PORTION_ORDER[a.portion] - PORTION_ORDER[b.portion] ||
          a.requestId.localeCompare(b.requestId),
      )
      .map(({ date: _date, ...rest }) => rest),
  }));
}

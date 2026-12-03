import { ProblemException } from '../../common/problem/problem.exception';
import { fieldProblem } from '../../common/problem/problems';
import type { HolidayType } from '../../db/schema';
import { datesBetween, daysBetween } from '../time/local-time';

/** The longest range one request may add (ATT-01). */
export const MAX_HOLIDAY_RANGE_DAYS = 31;

export type HolidayScope = 'group' | 'company';

/** A holiday row as the calendar rules see it. */
export interface HolidayRecord {
  readonly id: string;
  readonly companyId: string | null;
  readonly date: string;
  readonly name: string;
  readonly type: HolidayType;
  readonly archivedAt: Date | null;
}

/** One entry of a company's effective calendar (ATT-01). */
export interface CalendarEntry {
  readonly id: string;
  readonly date: string;
  readonly name: string;
  readonly type: HolidayType;
  readonly scope: HolidayScope;
  /** False for a group holiday the company works on (an exclusion), and for archived rows. */
  readonly observed: boolean;
  readonly exclusionReason: string | null;
  readonly archivedAt: Date | null;
}

/**
 * The dates of a holiday request: one date, or every date of the range (both ends included). A range
 * ending before it starts answers `422 HOLIDAY_RANGE_INVALID`; one longer than 31 days
 * `422 HOLIDAY_RANGE_TOO_LONG`, both on `endDate`.
 */
export function holidayDates(startDate: string, endDate?: string | null): string[] {
  const end = endDate ?? startDate;
  if (end < startDate) {
    throw fieldProblem('HOLIDAY_RANGE_INVALID', 'endDate', 'The range ends before it starts.');
  }
  if (daysBetween(startDate, end) + 1 > MAX_HOLIDAY_RANGE_DAYS) {
    throw fieldProblem(
      'HOLIDAY_RANGE_TOO_LONG',
      'endDate',
      `A range covers at most ${MAX_HOLIDAY_RANGE_DAYS} days.`,
    );
  }
  return datesBetween(startDate, end);
}

/**
 * `422 HOLIDAY_DUPLICATE`: the same name on these dates in the same calendar. `meta.dates` lists the
 * clashing dates (a range is all or nothing).
 */
export function holidayDuplicate(dates: readonly string[]): ProblemException {
  const sorted = [...new Set(dates)].sort();
  return new ProblemException({
    status: 422,
    code: 'HOLIDAY_DUPLICATE',
    detail: 'The calendar already has a holiday with this name on these dates.',
    errors: [{ path: 'name', code: 'HOLIDAY_DUPLICATE', message: sorted.join(', ') }],
    extensions: { meta: { dates: sorted } },
  });
}

export function scopeOf(record: Pick<HolidayRecord, 'companyId'>): HolidayScope {
  return record.companyId === null ? 'group' : 'company';
}

/**
 * Merges a company's effective calendar: group holidays (observed unless the company excluded them,
 * with the exclusion reason) and the company's own holidays, sorted by date, group rows first, then
 * by name. Archived group rows are left out. Archived company rows are left out unless
 * `includeArchivedCompanyRows`; they are then never observed.
 */
export function mergeCalendar(
  rows: readonly HolidayRecord[],
  exclusions: ReadonlyMap<string, string | null>,
  options: { includeArchivedCompanyRows?: boolean } = {},
): CalendarEntry[] {
  const entries: CalendarEntry[] = [];
  for (const row of rows) {
    const scope = scopeOf(row);
    if (row.archivedAt !== null && (scope === 'group' || !options.includeArchivedCompanyRows)) {
      continue;
    }
    const excluded = scope === 'group' && exclusions.has(row.id);
    entries.push({
      id: row.id,
      date: row.date,
      name: row.name,
      type: row.type,
      scope,
      observed: row.archivedAt === null && !excluded,
      exclusionReason: excluded ? (exclusions.get(row.id) ?? null) : null,
      archivedAt: row.archivedAt,
    });
  }
  return entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      Number(a.scope === 'company') - Number(b.scope === 'company') ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
}

/** The first observed holiday of a date's entries, group holidays first, or `null`. */
export function firstObserved(
  entries: readonly CalendarEntry[],
  date: string,
): CalendarEntry | null {
  return entries.find((entry) => entry.date === date && entry.observed) ?? null;
}

import type { AttendanceDayStatus } from '../../db/schema';

/** The count tiles of the team view (ATT-09, `onLeave` ATT-13), which also filter the list on tap. */
export const TEAM_FILTERS = [
  'present',
  'late',
  'pending',
  'absent',
  'incomplete',
  'off',
  'onLeave',
] as const;
export type TeamFilter = (typeof TEAM_FILTERS)[number];

/** Who is listed (ATT-09): direct reports, all reports (10 levels), or the whole company. */
export const TEAM_SCOPES = ['direct', 'all', 'company'] as const;
export type TeamScope = (typeof TEAM_SCOPES)[number];

export interface TeamDay {
  /** `null` for a day without a row (for example before the start date): left out of the counts. */
  readonly status: AttendanceDayStatus | null;
  readonly lateMinutes: number;
  /** ATT-13: a full day of approved leave, even before its row is computed. */
  readonly fullDayLeave: boolean;
}

export type TeamCounts = Readonly<Record<TeamFilter, number>>;

/**
 * Whether a person's day belongs to a tile. A full day of leave counts as "Cuti" only, never as
 * "Belum absen", "Tidak hadir" or "Libur" (ATT-13).
 */
export function inTile(day: TeamDay, tile: TeamFilter): boolean {
  const onLeave = day.fullDayLeave || day.status === 'on_leave';
  switch (tile) {
    case 'present':
      // Hadir: today's open days count, as do days with a clock-in never closed.
      return day.status === 'present' || day.status === 'open' || day.status === 'incomplete';
    case 'late':
      // Any day with late minutes, whatever its status.
      return day.lateMinutes > 0;
    case 'pending':
      return day.status === 'pending' && !onLeave;
    case 'absent':
      return day.status === 'absent' && !onLeave;
    case 'incomplete':
      return day.status === 'incomplete';
    case 'off':
      // Libur: holidays and days off are not counted as missing.
      return (day.status === 'holiday' || day.status === 'day_off') && !onLeave;
    case 'onLeave':
      return onLeave;
  }
}

/**
 * The counts of the team view: Hadir, Terlambat, Belum absen, Tidak hadir, Tidak lengkap, Libur and
 * Cuti.
 */
export function teamCounts(days: readonly TeamDay[]): TeamCounts {
  const counts = Object.fromEntries(TEAM_FILTERS.map((tile) => [tile, 0])) as Record<
    TeamFilter,
    number
  >;
  for (const day of days) {
    for (const tile of TEAM_FILTERS) {
      if (inTile(day, tile)) {
        counts[tile] += 1;
      }
    }
  }
  return counts;
}

/**
 * The default scope of a viewer: their team when they manage someone, else the company when they
 * hold `attendance.record.read`, else their (empty) team.
 */
export function defaultScope(hasReports: boolean, canReadCompany: boolean): TeamScope {
  return hasReports || !canReadCompany ? 'direct' : 'company';
}

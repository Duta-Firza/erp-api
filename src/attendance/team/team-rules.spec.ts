import { describe, expect, it } from 'vitest';
import { defaultScope, inTile, type TeamDay, teamCounts } from './team-rules';

describe('the team counts (ATT-09)', () => {
  it('counts each tile, with late days whatever their status and no-row days left out', () => {
    const day = (status: TeamDay['status'], lateMinutes = 0): TeamDay => ({
      status,
      lateMinutes,
      fullDayLeave: false,
    });
    expect(
      teamCounts([
        day('present'),
        day('present', 12),
        day('open', 5),
        day('incomplete'),
        day('pending'),
        day('absent'),
        day('holiday'),
        day('day_off'),
        day('on_leave'),
        day(null),
      ]),
    ).toEqual({ present: 4, late: 2, pending: 1, absent: 1, incomplete: 1, off: 2, onLeave: 1 });
  });

  it('counts a full day of leave as Cuti only, and a half day by its status (ATT-13)', () => {
    const leave = (status: TeamDay['status']): TeamDay => ({
      status,
      lateMinutes: 0,
      fullDayLeave: true,
    });
    // A row not recomputed yet, or none at all, still counts as leave.
    expect(teamCounts([leave('pending'), leave('absent'), leave('day_off'), leave(null)])).toEqual({
      present: 0,
      late: 0,
      pending: 0,
      absent: 0,
      incomplete: 0,
      off: 0,
      onLeave: 4,
    });
    expect(inTile({ status: 'absent', lateMinutes: 0, fullDayLeave: false }, 'absent')).toBe(true);
  });

  it('filters by tile', () => {
    const day = (status: TeamDay['status']): TeamDay => ({
      status,
      lateMinutes: 0,
      fullDayLeave: false,
    });
    expect(inTile(day('open'), 'present')).toBe(true);
    expect(inTile(day('day_off'), 'absent')).toBe(false);
    expect(inTile(day('absent'), 'off')).toBe(false);
    expect(inTile(day(null), 'pending')).toBe(false);
    expect(inTile(day('on_leave'), 'onLeave')).toBe(true);
  });

  it('resolves the default scope', () => {
    expect(defaultScope(true, true)).toBe('direct');
    expect(defaultScope(false, true)).toBe('company');
    expect(defaultScope(false, false)).toBe('direct');
  });
});

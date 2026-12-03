import { describe, expect, it } from 'vitest';
import { defaultScope, inTile, teamCounts } from './team-rules';

describe('the team counts (ATT-09)', () => {
  it('counts each tile, with late days whatever their status and no-row days left out', () => {
    expect(
      teamCounts([
        { status: 'present', lateMinutes: 0 },
        { status: 'present', lateMinutes: 12 },
        { status: 'open', lateMinutes: 5 },
        { status: 'incomplete', lateMinutes: 0 },
        { status: 'pending', lateMinutes: 0 },
        { status: 'absent', lateMinutes: 0 },
        { status: 'holiday', lateMinutes: 0 },
        { status: 'day_off', lateMinutes: 0 },
        { status: null, lateMinutes: 0 },
      ]),
    ).toEqual({ present: 4, late: 2, pending: 1, absent: 1, incomplete: 1, off: 2 });
  });

  it('filters by tile', () => {
    expect(inTile({ status: 'open', lateMinutes: 0 }, 'present')).toBe(true);
    expect(inTile({ status: 'day_off', lateMinutes: 0 }, 'absent')).toBe(false);
    expect(inTile({ status: 'absent', lateMinutes: 0 }, 'off')).toBe(false);
    expect(inTile({ status: null, lateMinutes: 0 }, 'pending')).toBe(false);
  });

  it('resolves the default scope', () => {
    expect(defaultScope(true, true)).toBe('direct');
    expect(defaultScope(false, true)).toBe('company');
    expect(defaultScope(false, false)).toBe('direct');
  });
});

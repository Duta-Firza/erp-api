import { describe, expect, it } from 'vitest';
import { type CalendarEntry, calendarDays, calendarRangeProblem } from './calendar-rules';

const entry = (values: Partial<CalendarEntry> & { name?: string }): CalendarEntry => {
  const { name = 'Budi', ...rest } = values;
  return {
    date: '2026-12-07',
    employee: { id: `id-${name}`, fullName: name, avatarUrl: null, positionTitle: null },
    leaveType: { id: 't1', name: 'Cuti tahunan', color: 'blue' },
    portion: 'full',
    status: 'approved',
    requestId: `r-${name}`,
    canOpen: false,
    ...rest,
  };
};

describe('the calendar range (LEV-07)', () => {
  it('allows up to 42 days, both ends included', () => {
    expect(calendarRangeProblem('2026-12-07', '2026-12-07')).toBeNull();
    expect(calendarRangeProblem('2026-11-30', '2027-01-10')).toBeNull();
    expect(calendarRangeProblem('2026-11-30', '2027-01-11')).toBe('DATE_RANGE_TOO_LONG');
    expect(calendarRangeProblem('2026-12-08', '2026-12-07')).toBe('DATE_RANGE_INVALID');
  });
});

describe('the calendar days (LEV-07)', () => {
  it('groups entries by date, leaves days without leave out, and orders people by name', () => {
    const days = calendarDays([
      entry({
        date: '2026-12-09',
        name: 'Siti',
        portion: 'second_half',
        status: 'pending',
        canOpen: true,
      }),
      entry({ date: '2026-12-07', name: 'Siti', portion: 'second_half' }),
      entry({ date: '2026-12-07', name: 'Andi' }),
      entry({ date: '2026-12-07', name: 'Siti', portion: 'first_half', requestId: 'r-0' }),
    ]);
    expect(days.map((item) => item.date)).toEqual(['2026-12-07', '2026-12-09']);
    expect(
      days[0]?.entries.map((item) => [item.employee.fullName, item.portion, item.requestId]),
    ).toEqual([
      ['Andi', 'full', 'r-Andi'],
      ['Siti', 'first_half', 'r-0'],
      ['Siti', 'second_half', 'r-Siti'],
    ]);
    expect(days[1]?.entries).toEqual([
      {
        employee: { id: 'id-Siti', fullName: 'Siti', avatarUrl: null, positionTitle: null },
        leaveType: { id: 't1', name: 'Cuti tahunan', color: 'blue' },
        portion: 'second_half',
        status: 'pending',
        requestId: 'r-Siti',
        canOpen: true,
      },
    ]);
    expect(calendarDays([])).toEqual([]);
  });
});

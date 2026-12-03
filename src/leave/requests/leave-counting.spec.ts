import { describe, expect, it } from 'vitest';
import { type CalendarDay, countDays, daysByPeriod, slotsOverlap } from './leave-counting';

const day = (date: string, overrides: Partial<CalendarDay> = {}): CalendarDay => ({
  date,
  inEmployment: true,
  scheduleWorking: !['2026-12-26', '2026-12-27', '2027-01-02', '2027-01-03'].includes(date),
  holiday: date === '2026-12-25' ? { name: 'Natal' } : null,
  ...overrides,
});
const week = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28'].map((date) =>
  day(date),
);
const base = {
  halfDayPart: null,
  leaveStartDate: '2026-01-01',
  basis: 'calendar' as const,
  joinDate: '2024-01-08',
};

describe('counting leave days (LEV-04)', () => {
  it('skips days off and holidays for working-day types', () => {
    const counted = countDays({ ...base, counting: 'working_days', calendar: week });
    expect(counted.map((d) => [d.date, d.reason, d.amount])).toEqual([
      ['2026-12-24', 'counted', 1],
      ['2026-12-25', 'holiday', 0],
      ['2026-12-26', 'day_off', 0],
      ['2026-12-27', 'day_off', 0],
      ['2026-12-28', 'counted', 1],
    ]);
    expect(counted[1]?.holidayName).toBe('Natal');
  });

  it('counts every date for calendar-day types, inside the employment and after the start date', () => {
    const calendar = [...week.slice(0, 3), day('2026-12-27', { inEmployment: false })];
    const counted = countDays({
      ...base,
      counting: 'calendar_days',
      leaveStartDate: '2026-12-25',
      calendar,
    });
    expect(counted.map((d) => d.reason)).toEqual([
      'before_start_date',
      'counted',
      'counted',
      'outside_employment',
    ]);
  });

  it('counts a half day as 0.5 on a single counted date only', () => {
    const half = countDays({
      ...base,
      counting: 'working_days',
      halfDayPart: 'second_half',
      calendar: [day('2026-12-24')],
    });
    expect(half[0]).toMatchObject({ amount: 0.5, portion: 'second_half' });
    const range = countDays({
      ...base,
      counting: 'working_days',
      halfDayPart: 'first_half',
      calendar: week,
    });
    expect(range[0]).toMatchObject({ amount: 1, portion: 'full' });
  });

  it('splits the days by leave year', () => {
    const calendar = ['2026-12-31', '2027-01-01', '2027-01-04'].map((date) =>
      day(date, { holiday: null, scheduleWorking: true }),
    );
    const counted = countDays({ ...base, counting: 'working_days', calendar });
    expect(daysByPeriod(counted)).toEqual([
      { periodStart: '2026-01-01', periodEnd: '2026-12-31', days: 1 },
      { periodStart: '2027-01-01', periodEnd: '2027-12-31', days: 2 },
    ]);
  });

  it('lets a morning and an afternoon share a date, but not a full day', () => {
    expect(slotsOverlap('first_half', 'second_half')).toBe(false);
    expect(slotsOverlap('full', 'second_half')).toBe(true);
    expect(slotsOverlap('first_half', 'first_half')).toBe(true);
  });
});

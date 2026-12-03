import { describe, expect, it } from 'vitest';
import { type MonthDay, monthBounds, monthDates, monthSummary } from './my-attendance-rules';

function day(date: string, values: Partial<MonthDay> = {}): MonthDay {
  return {
    date,
    status: null,
    expected: true,
    workingDay: true,
    holidayId: null,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyOutMinutes: 0,
    leavePortion: null,
    ...values,
  };
}

describe('monthSummary', () => {
  it('counts the month up to today, with days in progress and without future days', () => {
    const days: MonthDay[] = [
      day('2026-12-01', { status: 'present', workedMinutes: 480, lateMinutes: 12 }),
      day('2026-12-02', { status: 'present', workedMinutes: 420, earlyOutMinutes: 30 }),
      day('2026-12-03', { status: 'absent' }),
      day('2026-12-04', { status: 'incomplete', workedMinutes: 0, lateMinutes: 5 }),
      day('2026-12-05', { status: 'day_off', expected: false, workingDay: false }),
      day('2026-12-07', { status: 'holiday', expected: false, holidayId: 'h1' }),
      day('2026-12-08', { status: 'open', workedMinutes: 125 }),
      // Today, before the first clock-in, and future days.
      day('2026-12-09', { status: 'pending' }),
      day('2026-12-10', { status: null }),
      day('2026-12-25', { status: null, expected: false, holidayId: 'h2' }),
    ];
    expect(monthSummary(days, '2026-12-09')).toEqual({
      presentDays: 4,
      lateDays: 2,
      lateMinutes: 17,
      earlyOutDays: 1,
      absentDays: 1,
      incompleteDays: 1,
      workedMinutes: 1025,
      holidayDays: 1,
      onLeaveDays: 0,
    });
  });

  it('counts leave in halves up to today (ATT-13)', () => {
    const days: MonthDay[] = [
      day('2026-12-01', { status: 'on_leave', expected: false, leavePortion: 'full' }),
      day('2026-12-02', { status: 'present', leavePortion: 'first_half', workedMinutes: 240 }),
      day('2026-12-03', { status: 'absent', leavePortion: 'second_half' }),
      day('2026-12-05', { status: 'on_leave', expected: false, leavePortion: 'full' }),
      // Planned leave after today is left out.
      day('2026-12-10', { status: 'on_leave', expected: false, leavePortion: 'full' }),
    ];
    expect(monthSummary(days, '2026-12-09')).toMatchObject({
      onLeaveDays: 3,
      presentDays: 1,
      absentDays: 1,
    });
    expect(monthSummary(days.slice(0, 3), '2026-12-09').onLeaveDays).toBe(2);
  });

  it('ignores holidays on days off and counts nothing for an empty month', () => {
    expect(
      monthSummary(
        [
          day('2026-12-06', {
            workingDay: false,
            expected: false,
            holidayId: 'h1',
            status: 'day_off',
          }),
        ],
        '2026-12-31',
      ).holidayDays,
    ).toBe(0);
    expect(monthSummary([], '2026-12-31').presentDays).toBe(0);
  });
});

describe('the dates of a month', () => {
  it('knows the bounds of every month', () => {
    expect(monthBounds('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(monthBounds('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthBounds('2026-04')).toEqual({ from: '2026-04-01', to: '2026-04-30' });
  });

  it('keeps the employment, from the start date on, plus earlier days with rows', () => {
    const dates = monthDates(
      '2026-11',
      { joinDate: '2026-11-03', endDate: '2026-11-20' },
      '2026-11-10',
      new Set(['2026-11-05', '2026-11-01']),
    );
    expect(dates[0]).toBe('2026-11-05');
    expect(dates[1]).toBe('2026-11-10');
    expect(dates.at(-1)).toBe('2026-11-20');
    expect(dates).toHaveLength(12);
  });
});

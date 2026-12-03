import { describe, expect, it } from 'vitest';
import { addMonths, periodLabel, periodProblem, type RecapDay, recapOf } from './report-rules';

describe('the report period (ATT-10)', () => {
  it('adds calendar months, clamped to the end of a shorter month', () => {
    expect(addMonths('2026-10-01', 3)).toBe('2027-01-01');
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28');
    expect(addMonths('2026-12-31', 1)).toBe('2027-01-31');
  });

  it('limits the recap to 3 months and the other views to 31 days', () => {
    expect(periodProblem('recap', '2026-10-01', '2026-12-31')).toBeNull();
    expect(periodProblem('recap', '2026-10-01', '2027-01-01')).toBe('DATE_RANGE_TOO_LONG');
    expect(periodProblem('daily', '2026-12-01', '2026-12-31')).toBeNull();
    expect(periodProblem('events', '2026-11-30', '2026-12-31')).toBe('DATE_RANGE_TOO_LONG');
    expect(periodProblem('daily', '2026-12-02', '2026-12-01')).toBe('DATE_RANGE_INVALID');
    expect(periodProblem('recap', '2026-12-01', '2026-12-01')).toBeNull();
  });

  it('names a whole month by the month, else by both dates', () => {
    expect(periodLabel('2026-12-01', '2026-12-31')).toBe('2026-12');
    expect(periodLabel('2027-02-01', '2027-02-28')).toBe('2027-02');
    expect(periodLabel('2026-12-01', '2026-12-30')).toBe('2026-12-01_2026-12-30');
    expect(periodLabel('2026-10-01', '2026-12-31')).toBe('2026-10-01_2026-12-31');
  });
});

describe('the recap (ATT-10)', () => {
  const day = (date: string, values: Partial<RecapDay>): RecapDay => ({
    date,
    status: 'present',
    expected: true,
    lateMinutes: 0,
    earlyOutMinutes: 0,
    shortMinutes: 0,
    workedMinutes: 0,
    leavePortion: null,
    ...values,
  });

  it('adds up the days of an employee up to today', () => {
    const days = [
      day('2026-12-01', { lateMinutes: 15, workedMinutes: 480 }),
      day('2026-12-02', { status: 'incomplete' }),
      day('2026-12-03', { status: 'open', lateMinutes: 5, workedMinutes: 60 }),
      day('2026-12-04', { status: 'absent' }),
      day('2026-12-05', { status: 'day_off', expected: false }),
      day('2026-12-06', { status: 'holiday', expected: false }),
      day('2026-12-07', { earlyOutMinutes: 30, shortMinutes: 20, workedMinutes: 400 }),
      day('2026-12-08', { status: 'on_leave', expected: false, leavePortion: 'full' }),
      day('2026-12-09', { status: 'pending' }),
    ];
    expect(recapOf(days, '2026-12-31')).toEqual({
      expectedDays: 6,
      presentDays: 4,
      lateDays: 2,
      lateMinutes: 20,
      earlyOutDays: 1,
      earlyOutMinutes: 30,
      shortDays: 1,
      shortMinutes: 20,
      absentDays: 1,
      incompleteDays: 1,
      holidayDays: 1,
      onLeaveDays: 1,
      workedMinutes: 940,
    });
    expect(recapOf(days, '2026-12-02')).toMatchObject({ expectedDays: 2, presentDays: 2 });
    expect(recapOf([], '2026-12-31').expectedDays).toBe(0);
  });

  it('counts leave, expected and absent days in halves (ATT-13)', () => {
    const days = [
      // A full day of leave on a working day, and on a weekend of a calendar-day leave.
      day('2026-12-07', { status: 'on_leave', expected: false, leavePortion: 'full' }),
      day('2026-12-12', { status: 'on_leave', expected: false, leavePortion: 'full' }),
      // A morning leave, then present; an afternoon leave, then absent.
      day('2026-12-08', { status: 'present', leavePortion: 'first_half', workedMinutes: 240 }),
      day('2026-12-09', { status: 'absent', leavePortion: 'second_half' }),
      day('2026-12-10', { status: 'present', workedMinutes: 480 }),
      day('2026-12-11', { status: 'absent' }),
    ];
    expect(recapOf(days, '2026-12-31')).toMatchObject({
      onLeaveDays: 3,
      expectedDays: 3,
      absentDays: 1.5,
      presentDays: 2,
      workedMinutes: 720,
    });
  });
});

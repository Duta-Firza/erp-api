import { describe, expect, it } from 'vitest';
import {
  addDays,
  datesBetween,
  daysBetween,
  isoWeekdayOf,
  isTimeOfDay,
  localDateOf,
  localHourOf,
  localMinutesOf,
  minutesOfTime,
  timeOfMinutes,
  yearBounds,
  zonedInstant,
} from './local-time';

describe('local dates', () => {
  it('reads the local date of an instant in each Indonesian zone', () => {
    // 16:30 UTC is 23:30 in Jakarta, 00:30 the next day in Makassar and 01:30 in Jayapura.
    const instant = new Date('2026-12-31T16:30:00Z');
    expect(localDateOf('Asia/Jakarta', instant)).toBe('2026-12-31');
    expect(localDateOf('Asia/Makassar', instant)).toBe('2027-01-01');
    expect(localDateOf('Asia/Jayapura', instant)).toBe('2027-01-01');
    expect(localMinutesOf('Asia/Jakarta', instant)).toBe(23 * 60 + 30);
    expect(localHourOf('Asia/Jayapura', instant)).toBe(1);
  });

  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(daysBetween('2026-12-01', '2026-12-31')).toBe(30);
    expect(daysBetween('2026-12-31', '2026-12-01')).toBe(-30);
    expect(datesBetween('2026-12-30', '2027-01-02')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
    expect(datesBetween('2026-12-02', '2026-12-01')).toEqual([]);
    expect(yearBounds(2026)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
  });

  it('gives ISO weekdays, Monday 1 to Sunday 7', () => {
    expect(isoWeekdayOf('2026-12-07')).toBe(1);
    expect(isoWeekdayOf('2026-12-03')).toBe(4);
    expect(isoWeekdayOf('2026-12-06')).toBe(7);
  });
});

describe('times of day', () => {
  it('converts between HH:mm and minutes', () => {
    expect(minutesOfTime('08:00')).toBe(480);
    expect(minutesOfTime('23:59')).toBe(1439);
    expect(timeOfMinutes(1020)).toBe('17:00');
    expect(timeOfMinutes(5)).toBe('00:05');
    expect(isTimeOfDay('24:00')).toBe(false);
    expect(isTimeOfDay('8:00')).toBe(false);
    expect(() => minutesOfTime('7:5')).toThrow();
  });

  it('finds the instant of a local time in a timezone', () => {
    expect(zonedInstant('2026-12-07', 8 * 60, 'Asia/Jakarta').toISOString()).toBe(
      '2026-12-07T01:00:00.000Z',
    );
    expect(zonedInstant('2026-12-07', 8 * 60, 'Asia/Makassar').toISOString()).toBe(
      '2026-12-07T00:00:00.000Z',
    );
    expect(zonedInstant('2026-12-07', 6 * 60, 'Asia/Jayapura').toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
  });
});

import { describe, expect, it } from 'vitest';
import type { ScheduleSnapshot } from '../../db/schema';
import {
  expectedEnd,
  hrClockOutAt,
  hrClockOutValid,
  type OpenDay,
  reminderDue,
} from './clock-out-rules';

const fixed: ScheduleSnapshot = {
  type: 'fixed',
  day: { working: true, start: '08:00', end: '17:00', requiredMinutes: null, latestStart: null },
  breakMinutes: 60,
  lateGraceMinutes: 0,
  earlyOutGraceMinutes: 0,
};
const flexible: ScheduleSnapshot = {
  type: 'flexible',
  day: { working: true, start: null, end: null, requiredMinutes: 480, latestStart: '10:00' },
  breakMinutes: 60,
  lateGraceMinutes: 0,
  earlyOutGraceMinutes: 0,
};

const day = (values: Partial<OpenDay>): OpenDay => ({
  date: '2026-11-16',
  timeZone: 'Asia/Jakarta',
  expected: true,
  schedule: fixed,
  firstInAt: new Date('2026-11-16T01:05:00Z'),
  leavePortion: null,
  ...values,
});

describe('the expected end of a day (ATT-11)', () => {
  it('is the scheduled end on fixed working days', () => {
    expect(expectedEnd(day({})).toISOString()).toBe('2026-11-16T10:00:00.000Z');
    expect(
      expectedEnd(
        day({ timeZone: 'Asia/Jayapura', firstInAt: new Date('2026-11-15T23:00:00Z') }),
      ).toISOString(),
    ).toBe('2026-11-16T08:00:00.000Z');
  });

  it('crosses midnight when the end is not after the start', () => {
    const night = { ...fixed, day: { ...fixed.day, start: '22:00', end: '06:00' } };
    expect(expectedEnd(day({ schedule: night })).toISOString()).toBe('2026-11-16T23:00:00.000Z');
  });

  it('is the clock-in plus the required time and the break on flexible days', () => {
    expect(expectedEnd(day({ schedule: flexible })).toISOString()).toBe('2026-11-16T10:05:00.000Z');
  });

  it('is the clock-in plus nine hours on days off and holidays', () => {
    const off = { ...fixed, day: { ...fixed.day, working: false } };
    expect(expectedEnd(day({ schedule: off, expected: false })).toISOString()).toBe(
      '2026-11-16T10:05:00.000Z',
    );
    expect(expectedEnd(day({ expected: false })).toISOString()).toBe('2026-11-16T10:05:00.000Z');
    expect(expectedEnd(day({ schedule: null })).toISOString()).toBe('2026-11-16T10:05:00.000Z');
  });

  it('ends an afternoon leave at the midpoint, and a full day of leave as a day off (ATT-13)', () => {
    // 08:00–17:00: the midpoint is 12:30 (05:30Z in Jakarta).
    expect(expectedEnd(day({ leavePortion: 'second_half' })).toISOString()).toBe(
      '2026-11-16T05:30:00.000Z',
    );
    expect(expectedEnd(day({ leavePortion: 'first_half' })).toISOString()).toBe(
      '2026-11-16T10:00:00.000Z',
    );
    // A full day of leave is stored as not expected; the rule holds even if it were not.
    expect(expectedEnd(day({ leavePortion: 'full', expected: false })).toISOString()).toBe(
      '2026-11-16T10:05:00.000Z',
    );
    expect(expectedEnd(day({ leavePortion: 'full' })).toISOString()).toBe(
      '2026-11-16T10:05:00.000Z',
    );
    // Flexible: half the required minutes plus the break.
    expect(
      expectedEnd(day({ schedule: flexible, leavePortion: 'second_half' })).toISOString(),
    ).toBe('2026-11-16T06:05:00.000Z');
  });
});

describe('when the reminder is due (ATT-11)', () => {
  const open = { ...day({}), openInAt: new Date('2026-11-16T01:05:00Z') };

  it('waits the reminder delay after the expected end, until the clock-in closes', () => {
    expect(reminderDue(open, 60, 16, new Date('2026-11-16T10:59:00Z'))).toBe(false);
    expect(reminderDue(open, 60, 16, new Date('2026-11-16T11:00:00Z'))).toBe(true);
    expect(reminderDue(open, 15, 16, new Date('2026-11-16T10:15:00Z'))).toBe(true);
    expect(reminderDue(open, 60, 16, new Date('2026-11-16T17:05:00Z'))).toBe(false);
  });
});

describe('the time of an HR clock-out (ATT-11)', () => {
  const openInAt = new Date('2026-11-16T01:05:00Z');
  const now = new Date('2026-12-03T00:00:00Z');

  it('is the local time on the attendance day, or the next date before the clock-in', () => {
    expect(hrClockOutAt('2026-11-16', '17:30', 'Asia/Jakarta', openInAt).toISOString()).toBe(
      '2026-11-16T10:30:00.000Z',
    );
    const late = new Date('2026-11-16T14:30:00Z');
    expect(hrClockOutAt('2026-11-16', '02:00', 'Asia/Jakarta', late).toISOString()).toBe(
      '2026-11-16T19:00:00.000Z',
    );
  });

  it('must close the clock-in within the shift limit and not lie in the future', () => {
    const at = (time: string) => hrClockOutAt('2026-11-16', time, 'Asia/Jakarta', openInAt);
    expect(hrClockOutValid(at('17:30'), openInAt, 16, now)).toBe(true);
    expect(hrClockOutValid(at('00:05'), openInAt, 16, now)).toBe(true);
    expect(hrClockOutValid(at('00:06'), openInAt, 16, now)).toBe(false);
    expect(hrClockOutValid(at('07:00'), openInAt, 16, now)).toBe(false);
    expect(hrClockOutValid(at('17:30'), openInAt, 16, new Date('2026-11-16T10:00:00Z'))).toBe(
      false,
    );
  });
});

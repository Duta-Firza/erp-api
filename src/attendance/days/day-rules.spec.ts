import { describe, expect, it } from 'vitest';
import type { ScheduleSnapshot, Timezone } from '../../db/schema';
import { zonedInstant } from '../time/local-time';
import { type ComputedDay, computeDay, type DayComputationInput, type DayEvent } from './day-rules';

const FIXED: ScheduleSnapshot = {
  type: 'fixed',
  day: { working: true, start: '08:00', end: '17:00', requiredMinutes: null, latestStart: null },
  breakMinutes: 60,
  lateGraceMinutes: 10,
  earlyOutGraceMinutes: 5,
};
const FLEXIBLE: ScheduleSnapshot = {
  type: 'flexible',
  day: { working: true, start: null, end: null, requiredMinutes: 480, latestStart: '10:00' },
  breakMinutes: 60,
  lateGraceMinutes: 15,
  earlyOutGraceMinutes: 0,
};
const OFF: ScheduleSnapshot = {
  ...FIXED,
  day: { working: false, start: null, end: null, requiredMinutes: null, latestStart: null },
};

const DATE = '2026-12-07';

/** An instant at a local time on DATE (or another date), in a timezone. */
function at(time: string, timezone: Timezone = 'Asia/Jakarta', date = DATE): Date {
  const [hours, minutes] = time.split(':').map(Number);
  return zonedInstant(date, (hours ?? 0) * 60 + (minutes ?? 0), timezone);
}

function events(
  pairs: readonly (readonly ['in' | 'out', Date])[],
  flags: DayEvent['flags'] = [],
): DayEvent[] {
  return pairs.map(([kind, occurredAt]) => ({ kind, occurredAt, flags }));
}

function compute(overrides: Partial<DayComputationInput> = {}): ComputedDay | null {
  return computeDay({
    date: DATE,
    timezone: 'Asia/Jakarta',
    now: at('23:00', 'Asia/Jakarta', '2026-12-10'),
    employment: { joinDate: '2026-01-05', endDate: null },
    attendanceStartDate: '2026-12-01',
    maxShiftHours: 16,
    schedule: { id: 'reguler', snapshot: FIXED },
    holidayId: null,
    events: [],
    leave: null,
    ...overrides,
  });
}

describe('computeDay: statuses', () => {
  it('is present with closed pairs, and counts presence and worked minutes', () => {
    const day = compute({
      events: events([
        ['in', at('07:55')],
        ['out', at('17:05')],
      ]),
    });
    expect(day).toMatchObject({
      status: 'present',
      expected: true,
      presenceMinutes: 550,
      workedMinutes: 490,
      lateMinutes: 0,
      earlyOutMinutes: 0,
      eventCount: 2,
      scheduleId: 'reguler',
    });
    expect(day?.firstInAt).toEqual(at('07:55'));
    expect(day?.lastOutAt).toEqual(at('17:05'));
  });

  it('is open while the last clock-in is younger than maxShiftHours, then incomplete', () => {
    const clockIn = events([['in', at('08:00')]]);
    expect(compute({ events: clockIn, now: at('12:00') })).toMatchObject({
      status: 'open',
      presenceMinutes: 0,
    });
    expect(compute({ events: clockIn, now: at('23:59') })?.status).toBe('open');
    expect(
      compute({ events: clockIn, now: at('00:00', 'Asia/Jakarta', '2026-12-08') })?.status,
    ).toBe('incomplete');
  });

  it('is incomplete when an earlier clock-in was never closed, and open wins while one is', () => {
    const list = events([
      ['in', at('01:00')],
      ['in', at('18:00')],
      ['out', at('20:00')],
    ]);
    expect(compute({ events: list })).toMatchObject({ status: 'incomplete', presenceMinutes: 120 });
    const openLater = events([
      ['in', at('01:00')],
      ['in', at('18:00')],
    ]);
    expect(compute({ events: openLater, now: at('19:00') })?.status).toBe('open');
  });

  it('adds up several pairs, without the gaps', () => {
    const day = compute({
      events: events([
        ['in', at('08:00')],
        ['out', at('10:00')],
        ['in', at('11:00')],
        ['out', at('13:30')],
        ['in', at('14:00')],
        ['out', at('17:00')],
      ]),
    });
    expect(day).toMatchObject({ status: 'present', presenceMinutes: 450, workedMinutes: 390 });
  });

  it('is pending before local midnight and absent after it, on an expected day', () => {
    expect(compute({ now: at('10:00') })?.status).toBe('pending');
    expect(compute({ now: at('23:59') })?.status).toBe('pending');
    expect(compute({ now: at('00:00', 'Asia/Jakarta', '2026-12-08') })?.status).toBe('absent');
  });

  it('is holiday for an observed holiday on a working day, day_off on a day off', () => {
    expect(compute({ holidayId: 'h1' })).toMatchObject({
      status: 'holiday',
      expected: false,
      holidayId: 'h1',
    });
    expect(compute({ schedule: { id: 'reguler', snapshot: OFF } })).toMatchObject({
      status: 'day_off',
      expected: false,
    });
    expect(compute({ schedule: { id: 'reguler', snapshot: OFF }, holidayId: 'h1' })?.status).toBe(
      'day_off',
    );
    expect(compute({ schedule: null })?.status).toBe('day_off');
  });

  it('records work on a holiday as present, not expected, without lateness', () => {
    const day = compute({
      holidayId: 'h1',
      events: events([
        ['in', at('09:30')],
        ['out', at('12:00')],
      ]),
    });
    expect(day).toMatchObject({
      status: 'present',
      expected: false,
      lateMinutes: 0,
      workedMinutes: 150,
    });
  });
});

describe('computeDay: lateness, early leave and short days', () => {
  it('counts late minutes from the start, once past the grace period', () => {
    const late = (time: string) =>
      compute({
        events: events([
          ['in', at(time)],
          ['out', at('17:30')],
        ]),
      })?.lateMinutes;
    expect(late('08:10')).toBe(0);
    expect(late('08:11')).toBe(11);
    expect(late('09:00')).toBe(60);
  });

  it('counts early-out minutes from the end, once before end minus grace', () => {
    const early = (time: string) =>
      compute({
        events: events([
          ['in', at('08:00')],
          ['out', at(time)],
        ]),
      })?.earlyOutMinutes;
    expect(early('16:55')).toBe(0);
    expect(early('16:54')).toBe(6);
    expect(early('15:00')).toBe(120);
  });

  it('measures flexible days against the latest start and the required minutes', () => {
    const day = compute({
      schedule: { id: 'flex', snapshot: FLEXIBLE },
      events: events([
        ['in', at('10:20')],
        ['out', at('17:20')],
      ]),
    });
    expect(day).toMatchObject({
      status: 'present',
      lateMinutes: 20,
      earlyOutMinutes: 0,
      presenceMinutes: 420,
      workedMinutes: 360,
      shortMinutes: 120,
    });
    const onTime = compute({
      schedule: { id: 'flex', snapshot: FLEXIBLE },
      events: events([
        ['in', at('10:15')],
        ['out', at('20:00')],
      ]),
    });
    expect(onTime).toMatchObject({ lateMinutes: 0, shortMinutes: 0 });
    const noLatestStart = compute({
      schedule: {
        id: 'flex',
        snapshot: { ...FLEXIBLE, day: { ...FLEXIBLE.day, latestStart: null } },
      },
      events: events([
        ['in', at('13:00')],
        ['out', at('14:00')],
      ]),
    });
    expect(noLatestStart).toMatchObject({ lateMinutes: 0, shortMinutes: 420 });
  });

  it('deducts the break only when the presence is more than 4 hours', () => {
    const worked = (out: string) =>
      compute({
        events: events([
          ['in', at('08:00')],
          ['out', at(out)],
        ]),
      })?.workedMinutes;
    expect(worked('12:00')).toBe(240);
    expect(worked('12:01')).toBe(181);
    expect(worked('12:30')).toBe(210);
  });

  it('rounds minutes down', () => {
    const day = compute({
      events: [
        { kind: 'in', occurredAt: new Date(at('08:00').getTime() + 59_000), flags: [] },
        { kind: 'out', occurredAt: new Date(at('09:00').getTime() + 58_000), flags: [] },
      ],
    });
    expect(day?.presenceMinutes).toBe(59);
  });

  it('does not count an open day as an early out', () => {
    const day = compute({
      events: events([
        ['in', at('08:00')],
        ['out', at('10:00')],
        ['in', at('11:00')],
      ]),
      now: at('12:00'),
    });
    expect(day).toMatchObject({ status: 'open', earlyOutMinutes: 0, presenceMinutes: 120 });
  });
});

describe('computeDay: dates and timezones', () => {
  it('keeps a clock-out after midnight on the clock-in day, never as an early out', () => {
    const day = compute({
      events: events([
        ['in', at('16:00')],
        ['out', at('01:30', 'Asia/Jakarta', '2026-12-08')],
      ]),
    });
    expect(day).toMatchObject({
      status: 'present',
      presenceMinutes: 570,
      lateMinutes: 480,
      earlyOutMinutes: 0,
    });
  });

  it('gives no row before the start date without events, and a row with them', () => {
    expect(compute({ date: '2026-11-30', attendanceStartDate: '2026-12-01' })).toBeNull();
    const worked = compute({
      date: '2026-11-30',
      attendanceStartDate: '2026-12-01',
      events: events([
        ['in', at('08:00', 'Asia/Jakarta', '2026-11-30')],
        ['out', at('17:00', 'Asia/Jakarta', '2026-11-30')],
      ]),
    });
    expect(worked?.status).toBe('present');
  });

  it('gives no row outside the employment', () => {
    expect(compute({ employment: { joinDate: '2026-12-08', endDate: null } })).toBeNull();
    expect(compute({ employment: { joinDate: '2026-01-05', endDate: '2026-12-06' } })).toBeNull();
    expect(compute({ employment: { joinDate: DATE, endDate: DATE } })?.status).toBe('absent');
  });

  it('uses the day in Asia/Makassar and Asia/Jayapura', () => {
    for (const timezone of ['Asia/Makassar', 'Asia/Jayapura'] as const) {
      const day = compute({
        timezone,
        events: events([
          ['in', at('08:30', timezone)],
          ['out', at('17:00', timezone)],
        ]),
      });
      expect(day, timezone).toMatchObject({ status: 'present', lateMinutes: 30 });
      expect(compute({ timezone, now: at('23:59', timezone) })?.status, timezone).toBe('pending');
      expect(
        compute({ timezone, now: at('00:00', timezone, '2026-12-08') })?.status,
        timezone,
      ).toBe('absent');
    }
  });

  it('unions the event flags', () => {
    const day = compute({
      events: [
        { kind: 'in', occurredAt: at('08:00'), flags: ['outside_location', 'low_accuracy'] },
        { kind: 'out', occurredAt: at('17:00'), flags: ['offline', 'outside_location'] },
      ],
    });
    expect(day?.flags).toEqual(['low_accuracy', 'offline', 'outside_location']);
  });
});

describe('computeDay: approved leave (ATT-13)', () => {
  const FULL = { requestId: 'leave-1', portion: 'full' } as const;
  const MORNING = { requestId: 'leave-2', portion: 'first_half' } as const;
  const AFTERNOON = { requestId: 'leave-3', portion: 'second_half' } as const;
  const pair = (inAt: string, outAt: string) =>
    events([
      ['in', at(inAt)],
      ['out', at(outAt)],
    ]);
  const FLEX: Pick<DayComputationInput, 'schedule'> = {
    schedule: { id: 'flex', snapshot: FLEXIBLE },
  };

  it.each([
    ['a working day', {}],
    ['a weekend of a calendar-day leave', { schedule: { id: 'reguler', snapshot: OFF } }],
    ['a holiday', { holidayId: 'h1' }],
    ['a day without a schedule', { schedule: null }],
    ['today, before local midnight', { now: at('09:00') }],
  ] as const)('makes a full day of leave on_leave on %s', (_, overrides) => {
    const day = compute({ ...overrides, leave: FULL });
    expect(day).toMatchObject({
      status: 'on_leave',
      expected: false,
      lateMinutes: 0,
      earlyOutMinutes: 0,
      shortMinutes: 0,
      eventCount: 0,
      flags: [],
      leaveRequestId: 'leave-1',
      leavePortion: 'full',
    });
  });

  it('keeps the holiday of a full day of leave', () => {
    expect(compute({ holidayId: 'h1', leave: FULL })?.holidayId).toBe('h1');
  });

  it('sums clock events on a full day of leave and flags them, without lateness', () => {
    const day = compute({
      leave: FULL,
      events: [
        { kind: 'in', occurredAt: at('09:30'), flags: ['outside_location'] },
        { kind: 'out', occurredAt: at('15:00'), flags: [] },
      ],
    });
    expect(day).toMatchObject({
      status: 'on_leave',
      expected: false,
      presenceMinutes: 330,
      workedMinutes: 270,
      lateMinutes: 0,
      earlyOutMinutes: 0,
      eventCount: 2,
      flags: ['clocked_on_leave', 'outside_location'],
    });
    expect(
      compute({ leave: FULL, events: events([['in', at('09:30')]]), now: at('10:00') }),
    ).toMatchObject({ status: 'on_leave', flags: ['clocked_on_leave'] });
  });

  it('creates no row for leave outside the employment or before the start date', () => {
    expect(
      compute({ leave: FULL, date: '2026-11-30', attendanceStartDate: '2026-12-01' }),
    ).toBeNull();
    expect(
      compute({ leave: FULL, employment: { joinDate: '2026-12-08', endDate: null } }),
    ).toBeNull();
  });

  it.each([
    // [case, leave, events, now, expected]
    [
      'morning leave, on time at the midpoint plus grace',
      MORNING,
      ['12:40', '17:00'],
      null,
      { status: 'present', lateMinutes: 0, earlyOutMinutes: 0 },
    ],
    [
      'morning leave, late after the midpoint plus grace',
      MORNING,
      ['12:41', '17:00'],
      null,
      { status: 'present', lateMinutes: 11 },
    ],
    [
      'morning leave, leaving early before the end',
      MORNING,
      ['12:30', '16:54'],
      null,
      { status: 'present', earlyOutMinutes: 6 },
    ],
    [
      'afternoon leave, leaving at the midpoint minus grace',
      AFTERNOON,
      ['08:00', '12:25'],
      null,
      { status: 'present', lateMinutes: 0, earlyOutMinutes: 0 },
    ],
    [
      'afternoon leave, leaving early before it',
      AFTERNOON,
      ['08:00', '12:24'],
      null,
      { status: 'present', earlyOutMinutes: 6 },
    ],
    [
      'afternoon leave, late after the start plus grace',
      AFTERNOON,
      ['08:11', '12:30'],
      null,
      { status: 'present', lateMinutes: 11 },
    ],
  ] as const)(
    'measures a fixed day against the half-day window: %s',
    (_, leave, times, __, expected) => {
      const day = compute({ leave, events: pair(times[0], times[1]) });
      expect(day).toMatchObject({ ...expected, expected: true, leavePortion: leave.portion });
      expect(day?.leaveRequestId).toBe(leave.requestId);
    },
  );

  it('keeps the status of a half day from its events: absent, pending, open', () => {
    for (const leave of [MORNING, AFTERNOON]) {
      expect(compute({ leave }), leave.portion).toMatchObject({
        status: 'absent',
        expected: true,
        leavePortion: leave.portion,
      });
      expect(compute({ leave, now: at('11:00') })?.status, leave.portion).toBe('pending');
      expect(
        compute({ leave, events: events([['in', at('12:35')]]), now: at('13:00') })?.status,
        leave.portion,
      ).toBe('open');
    }
  });

  it('rounds the midpoint down to the minute', () => {
    // 08:00–16:59: 539 minutes, midpoint 12:29, so a morning leave is late after 12:39.
    const odd: ScheduleSnapshot = { ...FIXED, day: { ...FIXED.day, end: '16:59' } };
    const late = (time: string) =>
      compute({
        schedule: { id: 'odd', snapshot: odd },
        leave: MORNING,
        events: pair(time, '17:00'),
      })?.lateMinutes;
    expect(late('12:39')).toBe(0);
    expect(late('12:40')).toBe(11);
  });

  it('halves the required minutes of a flexible day; a morning leave has no lateness', () => {
    expect(compute({ ...FLEX, leave: MORNING, events: pair('14:00', '17:20') })).toMatchObject({
      status: 'present',
      lateMinutes: 0,
      workedMinutes: 200,
      shortMinutes: 40,
    });
    expect(compute({ ...FLEX, leave: AFTERNOON, events: pair('10:20', '14:20') })).toMatchObject({
      status: 'present',
      lateMinutes: 20,
      workedMinutes: 240,
      shortMinutes: 0,
    });
    expect(compute({ ...FLEX, leave: AFTERNOON })).toMatchObject({
      status: 'absent',
      expected: true,
      shortMinutes: 0,
    });
  });

  it('gives the same row for the same inputs', () => {
    const input = { leave: MORNING, events: pair('12:45', '17:00') };
    expect(compute(input)).toEqual(compute(input));
    expect(compute({ leave: FULL })).toEqual(compute({ leave: FULL }));
  });

  it('clears the leave columns without leave', () => {
    expect(compute()).toMatchObject({ leaveRequestId: null, leavePortion: null });
  });
});

describe('computeDay: corrections (ATT-12)', () => {
  it('carries the correction flag from correction events, or when only voids changed the day', () => {
    const corrected = compute({
      events: [
        { kind: 'in', occurredAt: at('08:00'), flags: [] },
        { kind: 'out', occurredAt: at('17:00'), flags: ['correction'] },
      ],
    });
    expect(corrected).toMatchObject({ status: 'present', flags: ['correction'] });
    expect(compute({ events: [], corrected: true })).toMatchObject({
      status: 'absent',
      flags: ['correction'],
    });
    expect(
      compute({ events: events([['in', at('08:00')]], ['offline']), corrected: true })?.flags,
    ).toEqual(['correction', 'offline']);
  });
});

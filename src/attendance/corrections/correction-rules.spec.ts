import { describe, expect, it } from 'vitest';
import type { StoredCorrectionChange } from '../../db/schema';
import { addDays, zonedInstant } from '../time/local-time';
import {
  type ActiveDayEvent,
  additionInstant,
  changeSummary,
  correctionWindow,
  dayLabel,
  durationLabel,
  inWindow,
  monthlyLimitReached,
  monthOf,
  type ResultingDayInput,
  resultingDay,
} from './correction-rules';

const DATE = '2026-12-01';
const ZONE = 'Asia/Jakarta';

/** An instant at a local time on DATE (or `days` later). */
function at(time: string, days = 0): Date {
  const [hours, minutes] = time.split(':').map(Number);
  return zonedInstant(addDays(DATE, days), (hours ?? 0) * 60 + (minutes ?? 0), ZONE);
}

let next = 0;
function event(kind: 'in' | 'out', time: string, days = 0): ActiveDayEvent {
  next += 1;
  return {
    id: `00000000-0000-7000-8000-${String(next).padStart(12, '0')}`,
    kind,
    occurredAt: at(time, days),
    source: 'online',
  };
}

const add = (kind: 'in' | 'out', time: string, nextDay = false): StoredCorrectionChange => ({
  action: 'add',
  kind,
  time,
  nextDay,
});
const drop = (target: ActiveDayEvent): StoredCorrectionChange => ({
  action: 'void',
  eventId: target.id,
});

function evaluate(overrides: Partial<ResultingDayInput>) {
  return resultingDay({
    date: DATE,
    timezone: ZONE,
    now: at('10:00', 2),
    maxShiftHours: 16,
    active: [],
    previousLast: null,
    nextFirst: null,
    changes: [],
    ...overrides,
  });
}

const codes = (result: ReturnType<typeof evaluate>) =>
  result.errors.map((error) =>
    error.code === 'CORRECTION_SEQUENCE_INVALID' ? `${error.code}:${error.problem}` : error.code,
  );

describe('resultingDay (ATT-12): the corrected day', () => {
  const lateIn = event('in', '08:47');
  const out = event('out', '17:00');
  const firstIn = event('in', '08:00');
  const doubleIn = event('in', '08:05');
  const night = event('in', '20:00');

  it.each<{
    name: string;
    input: Partial<ResultingDayInput>;
    errors: string[];
    after?: string[];
  }>([
    {
      name: 'a missing clock-out',
      input: { active: [firstIn], changes: [add('out', '17:00')] },
      errors: [],
      after: ['in@08:00', 'out@17:00'],
    },
    {
      name: 'a missing clock-in',
      input: { active: [out], changes: [add('in', '08:00')] },
      errors: [],
      after: ['in@08:00', 'out@17:00'],
    },
    {
      name: 'a changed time (void and add of the same kind)',
      input: { active: [lateIn, out], changes: [drop(lateIn), add('in', '08:00')] },
      errors: [],
      after: ['in@08:00', 'out@17:00'],
    },
    {
      name: 'a void of a double clock-in',
      input: { active: [firstIn, doubleIn, out], changes: [drop(doubleIn)] },
      errors: [],
      after: ['in@08:00', 'out@17:00'],
    },
    {
      name: 'a clock-out after midnight with nextDay',
      input: { active: [night], changes: [add('out', '02:00', true)] },
      errors: [],
      after: ['in@20:00', 'out@02:00'],
    },
    {
      name: 'a clock-out after midnight without nextDay',
      input: { active: [night], changes: [add('out', '02:00')] },
      errors: ['CORRECTION_SEQUENCE_INVALID:alternation'],
    },
    {
      name: 'a clock-in left open on a past day',
      input: { changes: [add('in', '08:00')] },
      errors: ['CORRECTION_SEQUENCE_INVALID:alternation'],
    },
    {
      name: 'today with an open clock-in (still at work)',
      input: { now: at('10:00'), changes: [add('in', '08:00')] },
      errors: [],
    },
    {
      name: 'an open clock-in before a later day’s event',
      input: { now: at('10:00'), changes: [add('in', '08:00')], nextFirst: at('08:00', 1) },
      errors: ['CORRECTION_SEQUENCE_INVALID:alternation'],
    },
    {
      name: 'a pair longer than maxShiftHours',
      input: { active: [event('in', '06:00')], changes: [add('out', '23:30')] },
      errors: ['CORRECTION_SEQUENCE_INVALID:shift_too_long'],
    },
    {
      name: 'a time in the future',
      input: { now: at('12:00'), active: [firstIn], changes: [add('out', '17:00')] },
      errors: ['CORRECTION_SEQUENCE_INVALID:in_future'],
    },
    {
      name: 'before the previous day’s last event',
      input: {
        active: [out],
        changes: [add('in', '06:00')],
        previousLast: at('06:30'),
      },
      errors: ['CORRECTION_SEQUENCE_INVALID:overlaps_adjacent_day'],
    },
    {
      name: 'after the next day’s first event',
      input: {
        active: [night],
        changes: [add('out', '02:00', true)],
        nextFirst: at('01:00', 1),
      },
      errors: ['CORRECTION_SEQUENCE_INVALID:overlaps_adjacent_day'],
    },
    {
      name: 'nothing to change',
      input: { active: [firstIn], changes: [] },
      errors: ['CORRECTION_NO_CHANGES'],
    },
    {
      name: 'items that cancel each other out',
      input: { active: [firstIn, out], changes: [drop(firstIn), add('in', '08:00')] },
      errors: ['CORRECTION_NO_CHANGES'],
    },
    {
      name: 'a void of an event that is not active on the day',
      input: { active: [firstIn], changes: [drop(lateIn), add('out', '17:00')] },
      errors: ['CORRECTION_EVENT_INVALID'],
    },
    {
      name: 'the same event voided twice',
      input: { active: [firstIn, doubleIn, out], changes: [drop(doubleIn), drop(doubleIn)] },
      errors: ['CORRECTION_EVENT_INVALID'],
    },
    {
      name: 'several problems at once, one entry each',
      input: {
        now: at('12:00'),
        active: [event('in', '06:00')],
        changes: [add('out', '23:30'), add('out', '23:45')],
      },
      errors: [
        'CORRECTION_SEQUENCE_INVALID:alternation',
        'CORRECTION_SEQUENCE_INVALID:shift_too_long',
        'CORRECTION_SEQUENCE_INVALID:in_future',
      ],
    },
  ])('$name', ({ input, errors, after }) => {
    const result = evaluate(input);
    expect(codes(result)).toEqual(errors);
    if (after !== undefined) {
      const label = (value: Date) =>
        new Intl.DateTimeFormat('en-GB', {
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
          timeZone: ZONE,
        }).format(value);
      expect(result.after.map((item) => `${item.kind}@${label(item.occurredAt)}`)).toEqual(after);
    }
  });

  it('marks what the correction voids and adds, and numbers the additions', () => {
    const result = evaluate({
      active: [lateIn, out],
      changes: [add('out', '18:00'), drop(lateIn), drop(out), add('in', '08:00')],
    });
    expect(result.errors).toEqual([]);
    expect(result.before.map((item) => [item.kind, item.change])).toEqual([
      ['in', 'void'],
      ['out', 'void'],
    ]);
    expect(
      result.after.map((item) => [item.kind, item.change, item.addition, item.source]),
    ).toEqual([
      ['in', 'add', 2, 'correction'],
      ['out', 'add', 1, 'correction'],
    ]);
  });

  it('counts the event limit on the resulting day', () => {
    const active: ActiveDayEvent[] = [];
    for (let hour = 0; hour < 10; hour += 1) {
      active.push(event('in', `0${hour}:00`.slice(-5)));
      active.push(event('out', `0${hour}:30`.slice(-5)));
    }
    const result = evaluate({ active, changes: [add('in', '11:00'), add('out', '11:30')] });
    expect(codes(result)).toEqual(['CORRECTION_SEQUENCE_INVALID:daily_limit']);
  });

  it('puts a next-day clock-out on the next date only', () => {
    expect(additionInstant(DATE, { kind: 'out', time: '02:00', nextDay: true }, ZONE)).toEqual(
      at('02:00', 1),
    );
    expect(additionInstant(DATE, { kind: 'in', time: '02:00', nextDay: true }, ZONE)).toEqual(
      at('02:00'),
    );
  });
});

describe('the correction window and the monthly limit (ATT-12)', () => {
  const base = {
    today: '2026-12-10',
    windowDays: 7,
    attendanceStartDate: '2026-01-01',
    joinDate: '2025-03-03',
    endDate: null,
  };

  it('goes back correction_window_days, not before the start date or the join date', () => {
    expect(correctionWindow(base)).toEqual({
      earliestDate: '2026-12-03',
      latestDate: '2026-12-10',
    });
    expect(correctionWindow({ ...base, joinDate: '2026-12-05' }).earliestDate).toBe('2026-12-05');
    expect(correctionWindow({ ...base, attendanceStartDate: '2026-12-08' }).earliestDate).toBe(
      '2026-12-08',
    );
    expect(correctionWindow({ ...base, endDate: '2026-12-09' }).latestDate).toBe('2026-12-09');
  });

  it('bounds HR corrections by the employment and today only', () => {
    expect(correctionWindow({ ...base, hr: true })).toEqual({
      earliestDate: '2025-03-03',
      latestDate: '2026-12-10',
    });
  });

  it('includes both ends and nothing in the future', () => {
    const window = correctionWindow(base);
    expect(inWindow('2026-12-03', window)).toBe(true);
    expect(inWindow('2026-12-10', window)).toBe(true);
    expect(inWindow('2026-12-02', window)).toBe(false);
    expect(inWindow('2026-12-11', window)).toBe(false);
  });

  it('reaches the monthly limit at the limit, never without one', () => {
    expect(monthlyLimitReached(5, null)).toBe(false);
    expect(monthlyLimitReached(1, 2)).toBe(false);
    expect(monthlyLimitReached(2, 2)).toBe(true);
  });

  it('knows the bounds of a month', () => {
    expect(monthOf('2026-02-14')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthOf('2028-02-10').to).toBe('2028-02-29');
    expect(monthOf('2026-12-31')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('the change summary and labels (ATT-12 cards)', () => {
  const lateIn = { kind: 'in' as const, occurredAt: at('08:47'), timezone: ZONE };
  const voided = new Map([['late-in', lateIn]]);
  const changes: StoredCorrectionChange[] = [
    add('out', '17:00'),
    { action: 'void', eventId: 'late-in' },
    add('in', '08:00'),
  ];

  it('pairs a void and an addition of the same kind as a changed time', () => {
    expect(changeSummary(changes, voided, 'id')).toBe('+ Pulang 17:00 · Masuk 08:47 → 08:00');
    expect(changeSummary(changes, voided, 'en')).toBe('+ Out 17:00 · In 08:47 → 08:00');
  });

  it('names lone voids and next-day clock-outs', () => {
    expect(changeSummary([{ action: 'void', eventId: 'late-in' }], voided, 'id')).toBe(
      '− Masuk 08:47',
    );
    expect(changeSummary([add('out', '02:00', true)], voided, 'id')).toBe(
      '+ Pulang 02:00 (+1 hari)',
    );
    expect(changeSummary([add('out', '02:00', true)], voided, 'en')).toBe('+ Out 02:00 (+1 day)');
  });

  it('labels a day with its status and worked time', () => {
    expect(durationLabel(480, 'id')).toBe('8 j 0 m');
    expect(durationLabel(485, 'en')).toBe('8 h 5 m');
    expect(dayLabel({ status: 'present', workedMinutes: 480 }, 'id')).toBe('Hadir, 8 j 0 m');
    expect(dayLabel({ status: 'incomplete', workedMinutes: 0 }, 'id')).toBe('Tidak lengkap');
    expect(dayLabel({ status: null, workedMinutes: 0 }, 'en')).toBe('—');
  });
});

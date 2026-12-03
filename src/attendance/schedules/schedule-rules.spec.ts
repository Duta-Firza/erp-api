import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import {
  assignmentOn,
  assignmentProblem,
  dayOn,
  defaultWeek,
  earlyOutBefore,
  earlyOutMinutes,
  followWorkWeek,
  fromStoredDays,
  lateAfter,
  lateMinutes,
  normalizeWeek,
  plannedMinutes,
  planReplacement,
  type ScheduleDayInput,
  type ScheduleTimingRules,
  toStoredDays,
  WEEKDAY_KEYS,
  type WeekdayKey,
  workingWeekdays,
} from './schedule-rules';

const OFF: ScheduleDayInput = { working: false };

function week(
  days: Partial<Record<WeekdayKey, ScheduleDayInput>>,
): Record<WeekdayKey, ScheduleDayInput> {
  return Object.fromEntries(WEEKDAY_KEYS.map((key) => [key, days[key] ?? OFF])) as Record<
    WeekdayKey,
    ScheduleDayInput
  >;
}

function problemOf(fn: () => unknown): ProblemException['problem'] | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProblemException) {
      return error.problem;
    }
    throw error;
  }
  return undefined;
}

const FIXED: ScheduleTimingRules = {
  type: 'fixed',
  breakMinutes: 60,
  lateGraceMinutes: 10,
  earlyOutGraceMinutes: 5,
};
const FLEXIBLE: ScheduleTimingRules = { ...FIXED, type: 'flexible' };

describe('schedule validation', () => {
  it('normalizes a fixed week and drops the flexible keys', () => {
    const result = normalizeWeek(
      'fixed',
      week({
        '1': { working: true, start: '08:00', end: '17:00', requiredMinutes: 480 },
        '2': { working: false, start: '08:00', end: '17:00' },
      }),
    );
    expect(result['1']).toEqual({
      working: true,
      start: '08:00',
      end: '17:00',
      requiredMinutes: null,
      latestStart: null,
    });
    expect(result['2']).toEqual({
      working: false,
      start: null,
      end: null,
      requiredMinutes: null,
      latestStart: null,
    });
    expect(workingWeekdays(result)).toEqual([1]);
  });

  it('refuses fixed days without times or ending before they start, one error per day', () => {
    const problem = problemOf(() =>
      normalizeWeek(
        'fixed',
        week({
          '1': { working: true, start: '08:00', end: '17:00' },
          '2': { working: true, start: '17:00', end: '08:00' },
          '3': { working: true, start: '09:00', end: '09:00' },
          '4': { working: true, start: '09:00' },
        }),
      ),
    );
    expect(problem?.code).toBe('SCHEDULE_TIME_INVALID');
    expect(problem?.errors?.map((error) => error.path)).toEqual(['days.2', 'days.3', 'days.4']);
  });

  it('needs the required minutes of flexible working days, and keeps an optional latest start', () => {
    const result = normalizeWeek(
      'flexible',
      week({
        '1': { working: true, requiredMinutes: 480, latestStart: '10:00', start: '08:00' },
        '2': { working: true, requiredMinutes: 240 },
      }),
    );
    expect(result['1']).toMatchObject({ start: null, requiredMinutes: 480, latestStart: '10:00' });
    expect(result['2']).toMatchObject({ requiredMinutes: 240, latestStart: null });
    const problem = problemOf(() => normalizeWeek('flexible', week({ '5': { working: true } })));
    expect(problem?.errors?.[0]?.path).toBe('days.5.requiredMinutes');
  });

  it('refuses a week without a working day', () => {
    expect(problemOf(() => normalizeWeek('fixed', week({})))?.code).toBe('SCHEDULE_NO_WORKING_DAY');
  });

  it('stores the type-specific shape and reads it back', () => {
    const fixed = normalizeWeek(
      'fixed',
      week({ '1': { working: true, start: '07:30', end: '16:30' } }),
    );
    const stored = toStoredDays('fixed', fixed);
    expect(stored['1']).toEqual({ working: true, start: '07:30', end: '16:30' });
    expect(stored['7']).toEqual({ working: false, start: null, end: null });
    expect(fromStoredDays('fixed', stored)).toEqual(fixed);
    const flexible = normalizeWeek(
      'flexible',
      week({ '6': { working: true, requiredMinutes: 300 } }),
    );
    expect(toStoredDays('flexible', flexible)['6']).toEqual({
      working: true,
      requiredMinutes: 300,
      latestStart: null,
    });
    expect(fromStoredDays('flexible', toStoredDays('flexible', flexible))).toEqual(flexible);
  });
});

describe('the default schedule and the work week', () => {
  it('builds Reguler from the work week: 08:00 to 17:00', () => {
    const reguler = defaultWeek([1, 2, 3, 4, 5, 6]);
    expect(workingWeekdays(reguler)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(reguler['6']).toMatchObject({ start: '08:00', end: '17:00' });
    expect(reguler['7'].working).toBe(false);
    expect(plannedMinutes({ ...FIXED, breakMinutes: 60 }, reguler['1'])).toBe(480);
  });

  it('follows a work week change: removed days off, added days copy the first working day', () => {
    const before = normalizeWeek(
      'fixed',
      week({
        '2': { working: true, start: '07:00', end: '15:00' },
        '3': { working: true, start: '09:00', end: '18:00' },
      }),
    );
    const after = followWorkWeek(before, [3, 6]);
    expect(workingWeekdays(after)).toEqual([3, 6]);
    expect(after['3']).toMatchObject({ start: '09:00', end: '18:00' });
    expect(after['6']).toMatchObject({ start: '07:00', end: '15:00' });
    expect(after['2'].working).toBe(false);

    const flexible = normalizeWeek(
      'flexible',
      week({ '1': { working: true, requiredMinutes: 420, latestStart: '10:00' } }),
    );
    expect(followWorkWeek(flexible, [1, 7])['7']).toMatchObject({
      requiredMinutes: 420,
      latestStart: '10:00',
    });
  });
});

describe('lateness and early-out thresholds', () => {
  const fixedDay = normalizeWeek(
    'fixed',
    week({ '1': { working: true, start: '08:00', end: '17:00' } }),
  )['1'];
  const flexibleDay = normalizeWeek(
    'flexible',
    week({ '1': { working: true, requiredMinutes: 480, latestStart: '10:00' } }),
  )['1'];
  const openFlexibleDay = normalizeWeek(
    'flexible',
    week({ '1': { working: true, requiredMinutes: 480 } }),
  )['1'];

  it('fixed: late after start plus grace, early before end minus grace', () => {
    expect(lateAfter(FIXED, fixedDay)).toBe(8 * 60 + 10);
    expect(lateMinutes(FIXED, fixedDay, 8 * 60 + 10)).toBe(0);
    expect(lateMinutes(FIXED, fixedDay, 8 * 60 + 11)).toBe(11);
    expect(earlyOutBefore(FIXED, fixedDay)).toBe(17 * 60 - 5);
    expect(earlyOutMinutes(FIXED, fixedDay, 16 * 60 + 55)).toBe(0);
    expect(earlyOutMinutes(FIXED, fixedDay, 16 * 60 + 30)).toBe(30);
  });

  it('flexible: late only after the latest start plus grace, never early out', () => {
    expect(lateAfter(FLEXIBLE, flexibleDay)).toBe(10 * 60 + 10);
    expect(lateMinutes(FLEXIBLE, flexibleDay, 10 * 60 + 30)).toBe(30);
    expect(lateAfter(FLEXIBLE, openFlexibleDay)).toBeNull();
    expect(lateMinutes(FLEXIBLE, openFlexibleDay, 13 * 60)).toBe(0);
    expect(earlyOutBefore(FLEXIBLE, flexibleDay)).toBeNull();
    expect(earlyOutMinutes(FLEXIBLE, flexibleDay, 9 * 60)).toBe(0);
    expect(plannedMinutes(FLEXIBLE, flexibleDay)).toBe(480);
  });

  it('applies nothing on a day off', () => {
    const off = defaultWeek([1])['7'];
    expect(lateAfter(FIXED, off)).toBeNull();
    expect(earlyOutBefore(FIXED, off)).toBeNull();
    expect(plannedMinutes(FIXED, off)).toBe(0);
  });

  it('reads the day of a local date by ISO weekday', () => {
    const reguler = defaultWeek([1, 2, 3, 4, 5]);
    expect(dayOn(reguler, '2026-12-07').working).toBe(true);
    expect(dayOn(reguler, '2026-12-06').working).toBe(false);
  });
});

describe('assignments', () => {
  const spans = [
    { id: 'a', scheduleId: 's1', effectiveFrom: '2026-01-01', effectiveTo: '2026-06-30' },
    { id: 'b', scheduleId: 's2', effectiveFrom: '2026-07-01', effectiveTo: null },
  ];

  it('resolves the assignment covering a date, with gaps falling back to none', () => {
    expect(assignmentOn(spans, '2026-03-01')?.id).toBe('a');
    expect(assignmentOn(spans, '2026-06-30')?.id).toBe('a');
    expect(assignmentOn(spans, '2027-01-01')?.id).toBe('b');
    expect(assignmentOn(spans, '2025-12-31')).toBeUndefined();
    expect(
      assignmentOn(
        [{ ...spans[0], id: 'c', effectiveTo: '2026-01-31' } as (typeof spans)[0]],
        '2026-02-01',
      ),
    ).toBeUndefined();
  });

  it('ends the covering assignment the day before and cancels later ones', () => {
    expect(planReplacement(spans, '2026-08-01')).toEqual({
      end: [{ id: 'b', effectiveTo: '2026-07-31' }],
      cancel: [],
    });
    expect(planReplacement(spans, '2026-03-01')).toEqual({
      end: [{ id: 'a', effectiveTo: '2026-02-28' }],
      cancel: ['b'],
    });
    expect(planReplacement(spans, '2026-07-01')).toEqual({ end: [], cancel: ['b'] });
    expect(planReplacement(spans, '2025-01-01')).toEqual({ end: [], cancel: ['a', 'b'] });
  });

  it('refuses dates before the join date or after the employment ends', () => {
    const employment = { joinDate: '2026-02-01', endDate: '2026-12-31' };
    expect(assignmentProblem(employment, '2026-01-31')).toBe('SCHEDULE_BEFORE_JOIN');
    expect(assignmentProblem(employment, '2026-02-01')).toBeNull();
    expect(assignmentProblem(employment, '2026-12-31')).toBeNull();
    expect(assignmentProblem(employment, '2027-01-01')).toBe('EMPLOYMENT_ENDED');
    expect(assignmentProblem({ joinDate: '2026-02-01', endDate: null }, '2030-01-01')).toBeNull();
  });
});

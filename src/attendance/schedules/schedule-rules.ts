import { ProblemException } from '../../common/problem/problem.exception';
import type { ProblemFieldError } from '../../common/problem/problem.schema';
import type { IsoWeekday, ScheduleType, StoredScheduleDay } from '../../db/schema';
import { addDays, isoWeekdayOf, minutesOfTime, timeOfMinutes } from '../time/local-time';

/** The keys of a schedule's `days`: ISO weekdays as strings, `1` = Monday ... `7` = Sunday. */
export const WEEKDAY_KEYS = ['1', '2', '3', '4', '5', '6', '7'] as const;
export type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

/** Required minutes of a flexible working day (ATT-02). */
export const MIN_REQUIRED_MINUTES = 60;
export const MAX_REQUIRED_MINUTES = 960;

/**
 * One day of a schedule as the API shows it: every key present, `null` where it does not apply.
 * Fixed working days have `start` and `end`; flexible working days `requiredMinutes` and an optional
 * `latestStart`. Days off have only `working: false`.
 */
export interface ScheduleDay {
  readonly working: boolean;
  readonly start: string | null;
  readonly end: string | null;
  readonly requiredMinutes: number | null;
  readonly latestStart: string | null;
}

export type WeekSchedule = Readonly<Record<WeekdayKey, ScheduleDay>>;

/** A day as a client sends it: the keys of the other schedule type are ignored. */
export interface ScheduleDayInput {
  readonly working: boolean;
  readonly start?: string | null | undefined;
  readonly end?: string | null | undefined;
  readonly requiredMinutes?: number | null | undefined;
  readonly latestStart?: string | null | undefined;
}

/** The fields the lateness rules read. */
export interface ScheduleTimingRules {
  readonly type: ScheduleType;
  readonly breakMinutes: number;
  readonly lateGraceMinutes: number;
  readonly earlyOutGraceMinutes: number;
}

const OFF: ScheduleDay = {
  working: false,
  start: null,
  end: null,
  requiredMinutes: null,
  latestStart: null,
};

/**
 * Validates and normalizes the seven days of a schedule (ATT-02). A fixed working day needs a start
 * and an end after it; a flexible working day needs its required minutes. Invalid days answer one
 * `422 SCHEDULE_TIME_INVALID` with an error per day (`days.<weekday>`); a week without a working day
 * answers `422 SCHEDULE_NO_WORKING_DAY`.
 */
export function normalizeWeek(
  type: ScheduleType,
  days: Readonly<Record<WeekdayKey, ScheduleDayInput>>,
): WeekSchedule {
  const errors: ProblemFieldError[] = [];
  const week = {} as Record<WeekdayKey, ScheduleDay>;
  for (const key of WEEKDAY_KEYS) {
    const day = days[key];
    if (!day.working) {
      week[key] = OFF;
      continue;
    }
    if (type === 'fixed') {
      const { start, end } = day;
      if (
        start === null ||
        start === undefined ||
        end === null ||
        end === undefined ||
        minutesOfTime(end) <= minutesOfTime(start)
      ) {
        errors.push({
          path: `days.${key}`,
          code: 'SCHEDULE_TIME_INVALID',
          message: 'A working day needs a start and an end after it.',
        });
        continue;
      }
      week[key] = { working: true, start, end, requiredMinutes: null, latestStart: null };
    } else {
      const { requiredMinutes } = day;
      if (requiredMinutes === null || requiredMinutes === undefined) {
        errors.push({
          path: `days.${key}.requiredMinutes`,
          code: 'SCHEDULE_TIME_INVALID',
          message: 'A flexible working day needs its required minutes.',
        });
        continue;
      }
      week[key] = {
        working: true,
        start: null,
        end: null,
        requiredMinutes,
        latestStart: day.latestStart ?? null,
      };
    }
  }
  if (errors.length > 0) {
    throw new ProblemException({
      status: 422,
      code: 'SCHEDULE_TIME_INVALID',
      detail: 'Some working days have invalid times.',
      errors,
    });
  }
  if (!WEEKDAY_KEYS.some((key) => week[key].working)) {
    throw new ProblemException({
      status: 422,
      code: 'SCHEDULE_NO_WORKING_DAY',
      detail: 'A schedule needs at least one working day.',
      errors: [{ path: 'days', code: 'SCHEDULE_NO_WORKING_DAY', message: 'Choose a working day' }],
    });
  }
  return week;
}

/** The stored form (ATT-02 data model): fixed `{ working, start, end }`, flexible `{ working, requiredMinutes, latestStart }`. */
export function toStoredDays(
  type: ScheduleType,
  week: WeekSchedule,
): Record<WeekdayKey, StoredScheduleDay> {
  const stored = {} as Record<WeekdayKey, StoredScheduleDay>;
  for (const key of WEEKDAY_KEYS) {
    const day = week[key];
    stored[key] =
      type === 'fixed'
        ? { working: day.working, start: day.start, end: day.end }
        : {
            working: day.working,
            requiredMinutes: day.requiredMinutes,
            latestStart: day.latestStart,
          };
  }
  return stored;
}

/** Reads stored days into the API form. Missing keys are days off. */
export function fromStoredDays(
  type: ScheduleType,
  stored: Readonly<Partial<Record<string, StoredScheduleDay>>>,
): WeekSchedule {
  const week = {} as Record<WeekdayKey, ScheduleDay>;
  for (const key of WEEKDAY_KEYS) {
    const day = stored[key];
    week[key] =
      day === undefined || !day.working
        ? OFF
        : type === 'fixed'
          ? {
              working: true,
              start: day.start ?? null,
              end: day.end ?? null,
              requiredMinutes: null,
              latestStart: null,
            }
          : {
              working: true,
              start: null,
              end: null,
              requiredMinutes: day.requiredMinutes ?? null,
              latestStart: day.latestStart ?? null,
            };
  }
  return week;
}

/** The working weekdays of a schedule, ascending: the company work week of the default (ORG-07). */
export function workingWeekdays(week: WeekSchedule): IsoWeekday[] {
  return WEEKDAY_KEYS.filter((key) => week[key].working).map((key) => Number(key) as IsoWeekday);
}

/** The default schedule "Reguler" of a company (ATT-02): its work week, 08:00 to 17:00. */
export function defaultWeek(workWeek: readonly IsoWeekday[]): WeekSchedule {
  const week = {} as Record<WeekdayKey, ScheduleDay>;
  for (const key of WEEKDAY_KEYS) {
    week[key] = workWeek.includes(Number(key) as IsoWeekday)
      ? { working: true, start: '08:00', end: '17:00', requiredMinutes: null, latestStart: null }
      : OFF;
  }
  return week;
}

/**
 * The default schedule after a work week change (ATT-02 clarification): removed days become days
 * off, and an added day copies the first working day (fixed: its times; flexible: its required
 * minutes and latest start). Returns the week unchanged when its working days already match.
 */
export function followWorkWeek(week: WeekSchedule, workWeek: readonly IsoWeekday[]): WeekSchedule {
  const template = WEEKDAY_KEYS.map((key) => week[key]).find((day) => day.working) ?? {
    ...OFF,
    working: true,
    start: '08:00',
    end: '17:00',
  };
  const next = {} as Record<WeekdayKey, ScheduleDay>;
  for (const key of WEEKDAY_KEYS) {
    const working = workWeek.includes(Number(key) as IsoWeekday);
    next[key] = !working ? OFF : week[key].working ? week[key] : template;
  }
  return next;
}

/** The schedule's day for a local date. */
export function dayOn(week: WeekSchedule, date: string): ScheduleDay {
  return week[String(isoWeekdayOf(date)) as WeekdayKey];
}

/**
 * Lateness threshold (ATT-02, computed in ATT-07): minutes after local midnight from which a first
 * clock-in is late, or `null` when lateness does not apply (a day off, or a flexible day without a
 * latest start). Fixed: `start + late grace`. Flexible: `latestStart + late grace`.
 */
export function lateAfter(rules: ScheduleTimingRules, day: ScheduleDay): number | null {
  if (!day.working) {
    return null;
  }
  const anchor = rules.type === 'fixed' ? day.start : day.latestStart;
  return anchor === null ? null : minutesOfTime(anchor) + rules.lateGraceMinutes;
}

/**
 * Early-out threshold: minutes after local midnight before which a last clock-out leaves early, or
 * `null` (flexible schedules and days off have no early out). Fixed: `end - early-out grace`.
 */
export function earlyOutBefore(rules: ScheduleTimingRules, day: ScheduleDay): number | null {
  if (!day.working || rules.type !== 'fixed' || day.end === null) {
    return null;
  }
  return minutesOfTime(day.end) - rules.earlyOutGraceMinutes;
}

/** Minutes late for a first clock-in at `firstInMinutes` after local midnight (0 when on time). */
export function lateMinutes(
  rules: ScheduleTimingRules,
  day: ScheduleDay,
  firstInMinutes: number,
): number {
  const threshold = lateAfter(rules, day);
  if (threshold === null || firstInMinutes <= threshold) {
    return 0;
  }
  const anchor = rules.type === 'fixed' ? day.start : day.latestStart;
  return firstInMinutes - minutesOfTime(anchor ?? '00:00');
}

/** Minutes left early for a last clock-out at `lastOutMinutes` (0 when not early). */
export function earlyOutMinutes(
  rules: ScheduleTimingRules,
  day: ScheduleDay,
  lastOutMinutes: number,
): number {
  const threshold = earlyOutBefore(rules, day);
  if (threshold === null || lastOutMinutes >= threshold || day.end === null) {
    return 0;
  }
  return minutesOfTime(day.end) - lastOutMinutes;
}

/**
 * Planned worked minutes of a day: fixed, `end - start - break`; flexible, the required minutes.
 * 08:00 to 17:00 with a 60-minute break is 480. Days off plan nothing.
 */
export function plannedMinutes(rules: ScheduleTimingRules, day: ScheduleDay): number {
  if (!day.working) {
    return 0;
  }
  if (rules.type === 'flexible') {
    return day.requiredMinutes ?? 0;
  }
  if (day.start === null || day.end === null) {
    return 0;
  }
  return Math.max(0, minutesOfTime(day.end) - minutesOfTime(day.start) - rules.breakMinutes);
}

/**
 * The midpoint of a fixed working day (ATT-13): `start + (end − start) / 2`, rounded down to the
 * minute, in minutes after local midnight; an end not after the start is on the next date. `null`
 * for days off and days without times.
 */
export function midpointMinutes(day: ScheduleDay): number | null {
  if (!day.working || day.start === null || day.end === null) {
    return null;
  }
  const start = minutesOfTime(day.start);
  const end =
    minutesOfTime(day.end) > start ? minutesOfTime(day.end) : minutesOfTime(day.end) + 1440;
  return start + Math.floor((end - start) / 2);
}

/**
 * The schedule's day as a half-day leave leaves it (ATT-13). Fixed days: a morning leave
 * (`first_half`) starts the day at the midpoint, so lateness counts from the midpoint plus the
 * grace; an afternoon leave (`second_half`) ends it at the midpoint, so leaving early counts before
 * the midpoint minus the grace. Flexible days: the required minutes are halved (rounded down), and
 * a morning leave has no lateness check (no latest start). Days off are unchanged.
 */
export function halfDayWindow(
  type: ScheduleType,
  day: ScheduleDay,
  portion: 'first_half' | 'second_half',
): ScheduleDay {
  if (!day.working) {
    return day;
  }
  if (type === 'flexible') {
    return {
      ...day,
      requiredMinutes: day.requiredMinutes === null ? null : Math.floor(day.requiredMinutes / 2),
      latestStart: portion === 'first_half' ? null : day.latestStart,
    };
  }
  const midpoint = midpointMinutes(day);
  if (midpoint === null) {
    return day;
  }
  const time = timeOfMinutes(midpoint % 1440);
  return portion === 'first_half' ? { ...day, start: time } : { ...day, end: time };
}

/** An assignment of a schedule to an employee, as a date range (both ends included). */
export interface AssignmentSpan {
  readonly id: string;
  readonly scheduleId: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

/** The assignment covering a date, if any. Assignments never overlap. */
export function assignmentOn<T extends AssignmentSpan>(
  assignments: readonly T[],
  date: string,
): T | undefined {
  return assignments.find(
    (item) => item.effectiveFrom <= date && (item.effectiveTo === null || item.effectiveTo >= date),
  );
}

/**
 * What a new assignment from `effectiveFrom` does to the existing ones (ATT-02 clarification): the
 * one covering the date ends the day before, and those starting on or after it are cancelled
 * (deleted, they never applied). The new assignment is open-ended.
 */
export function planReplacement(
  existing: readonly AssignmentSpan[],
  effectiveFrom: string,
): { end: { id: string; effectiveTo: string }[]; cancel: string[] } {
  const end: { id: string; effectiveTo: string }[] = [];
  const cancel: string[] = [];
  for (const item of existing) {
    if (item.effectiveFrom >= effectiveFrom) {
      cancel.push(item.id);
    } else if (item.effectiveTo === null || item.effectiveTo >= effectiveFrom) {
      end.push({ id: item.id, effectiveTo: addDays(effectiveFrom, -1) });
    }
  }
  return { end, cancel };
}

/** Why an employee cannot get an assignment from a date (bulk failures), or `null`. */
export function assignmentProblem(
  employment: { readonly joinDate: string; readonly endDate: string | null },
  effectiveFrom: string,
): 'SCHEDULE_BEFORE_JOIN' | 'EMPLOYMENT_ENDED' | null {
  if (effectiveFrom < employment.joinDate) {
    return 'SCHEDULE_BEFORE_JOIN';
  }
  if (employment.endDate !== null && employment.endDate < effectiveFrom) {
    return 'EMPLOYMENT_ENDED';
  }
  return null;
}

import type {
  AttendanceDayStatus,
  AttendanceEventSource,
  ClockEventKind,
  Locale,
  StoredCorrectionChange,
} from '../../db/schema';
import { DAILY_EVENT_LIMIT } from '../clock/clock-rules';
import { REPORT_LABELS } from '../reports/report-labels';
import {
  addDays,
  laterDate,
  localMinutesOf,
  minutesOfTime,
  timeOfMinutes,
  zonedInstant,
} from '../time/local-time';

/** At most this many items per correction (ATT-12). */
export const MAX_CORRECTION_CHANGES = 6;

/** The reason of a correction, and the HR note of an applied one: 10 to 500 characters. */
export const CORRECTION_REASON_LENGTH = { min: 10, max: 500 } as const;

/** The policy defaults and ranges (ATT-12 on ATT-03). */
export const CORRECTION_WINDOW_DAYS = { default: 7, min: 1, max: 60 } as const;
export const CORRECTION_MONTHLY_LIMIT = { min: 1, max: 31 } as const;

const HOUR_MS = 3_600_000;

/** The ways a resulting day can break the sequence rules (`CORRECTION_SEQUENCE_INVALID`). */
export const SEQUENCE_PROBLEMS = [
  'alternation',
  'shift_too_long',
  'in_future',
  'overlaps_adjacent_day',
  'daily_limit',
] as const;
export type SequenceProblem = (typeof SEQUENCE_PROBLEMS)[number];

/** A rule a correction breaks, with its problem members. */
export type CorrectionRuleError =
  | { readonly code: 'CORRECTION_DATE_OUT_OF_WINDOW'; readonly earliestDate: string }
  | { readonly code: 'CORRECTION_PENDING_EXISTS'; readonly correctionId: string }
  | { readonly code: 'CORRECTION_LIMIT_REACHED'; readonly limit: number }
  | { readonly code: 'CORRECTION_NO_CHANGES' }
  | { readonly code: 'CORRECTION_EVENT_INVALID'; readonly eventId: string }
  | { readonly code: 'CORRECTION_SEQUENCE_INVALID'; readonly problem: SequenceProblem };

/** An active clock event of the corrected day. */
export interface ActiveDayEvent {
  readonly id: string;
  readonly kind: ClockEventKind;
  readonly occurredAt: Date;
  readonly source: AttendanceEventSource;
}

/** An event of the day before the correction: `void` when the correction voids it. */
export interface BeforeEvent extends ActiveDayEvent {
  readonly change: 'none' | 'void';
}

/** An event of the resulting day: `add` (no ID yet) for the correction's additions. */
export interface AfterEvent {
  readonly id: string | null;
  readonly kind: ClockEventKind;
  readonly occurredAt: Date;
  readonly source: AttendanceEventSource;
  readonly change: 'none' | 'add';
  /** For additions: the item's position among the additions, from 1 (the idempotency key). */
  readonly addition?: number;
}

export interface ResultingDayInput {
  readonly date: string;
  readonly timezone: string;
  readonly now: Date;
  readonly maxShiftHours: number;
  /** The day's active events. */
  readonly active: readonly ActiveDayEvent[];
  /** The last active event of an earlier attendance day, if any. */
  readonly previousLast: Date | null;
  /** The first active event of a later attendance day, if any. */
  readonly nextFirst: Date | null;
  readonly changes: readonly StoredCorrectionChange[];
}

export interface ResultingDay {
  readonly before: BeforeEvent[];
  readonly after: AfterEvent[];
  /** `CORRECTION_NO_CHANGES`, `CORRECTION_EVENT_INVALID` or `CORRECTION_SEQUENCE_INVALID` ones. */
  readonly errors: CorrectionRuleError[];
}

/** The instant of an added event: the time on the corrected date, or the next one (`nextDay`). */
export function additionInstant(
  date: string,
  change: { readonly kind: ClockEventKind; readonly time: string; readonly nextDay: boolean },
  timezone: string,
): Date {
  const day = change.kind === 'out' && change.nextDay ? addDays(date, 1) : date;
  return zonedInstant(day, minutesOfTime(change.time), timezone);
}

function byTime<T extends { readonly occurredAt: Date; readonly kind: ClockEventKind }>(
  a: T,
  b: T,
): number {
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime() ||
    (a.kind === b.kind ? 0 : a.kind === 'in' ? -1 : 1)
  );
}

const signature = (events: readonly { kind: ClockEventKind; occurredAt: Date }[]) =>
  events.map((event) => `${event.kind}@${event.occurredAt.getTime()}`).join(',');

/**
 * The day a correction would give (ATT-12): the active events minus the voided ones plus the
 * additions, ordered by time, and what is wrong with it:
 *
 * - `CORRECTION_NO_CHANGES` without any item, or when the items cancel each other out;
 * - `CORRECTION_EVENT_INVALID` for each void naming no active event of the day (or twice the same);
 * - otherwise one `CORRECTION_SEQUENCE_INVALID` per problem: the events must alternate in, out, …
 *   starting with `in` and end with `out`, except while the last clock-in is still open (younger
 *   than `maxShiftHours`, nothing later) (`alternation`); every pair lasts at most `maxShiftHours`
 *   (`shift_too_long`); no addition is in the future (`in_future`); the day stays after the earlier
 *   days' last active event and before the later days' first one (`overlaps_adjacent_day`); at most
 *   20 active events (`daily_limit`).
 */
export function resultingDay(input: ResultingDayInput): ResultingDay {
  const errors: CorrectionRuleError[] = [];
  const activeIds = new Set(input.active.map((event) => event.id));
  const voided = new Set<string>();
  for (const change of input.changes) {
    if (change.action !== 'void') {
      continue;
    }
    if (!activeIds.has(change.eventId) || voided.has(change.eventId)) {
      errors.push({ code: 'CORRECTION_EVENT_INVALID', eventId: change.eventId });
    } else {
      voided.add(change.eventId);
    }
  }
  const before: BeforeEvent[] = [...input.active]
    .sort(byTime)
    .map((event) => ({ ...event, change: voided.has(event.id) ? 'void' : 'none' }));
  let addition = 0;
  const added: AfterEvent[] = [];
  for (const change of input.changes) {
    if (change.action === 'add') {
      addition += 1;
      added.push({
        id: null,
        kind: change.kind,
        occurredAt: additionInstant(input.date, change, input.timezone),
        source: 'correction',
        change: 'add',
        addition,
      });
    }
  }
  const after: AfterEvent[] = [
    ...before
      .filter((event) => event.change === 'none')
      .map((event) => ({
        id: event.id,
        kind: event.kind,
        occurredAt: event.occurredAt,
        source: event.source,
        change: 'none' as const,
      })),
    ...added,
  ].sort(byTime);

  if (input.changes.length === 0) {
    return { before, after, errors: [{ code: 'CORRECTION_NO_CHANGES' }] };
  }
  if (errors.length > 0) {
    return { before, after, errors };
  }
  if (signature(before) === signature(after)) {
    return { before, after, errors: [{ code: 'CORRECTION_NO_CHANGES' }] };
  }
  for (const problem of sequenceProblems(input, after, added)) {
    errors.push({ code: 'CORRECTION_SEQUENCE_INVALID', problem });
  }
  return { before, after, errors };
}

function sequenceProblems(
  input: ResultingDayInput,
  after: readonly AfterEvent[],
  added: readonly AfterEvent[],
): SequenceProblem[] {
  const problems = new Set<SequenceProblem>();
  const maxShiftMs = input.maxShiftHours * HOUR_MS;
  after.forEach((event, index) => {
    if (event.kind !== (index % 2 === 0 ? 'in' : 'out')) {
      problems.add('alternation');
    }
  });
  const last = after.at(-1);
  if (
    last?.kind === 'in' &&
    !(input.nextFirst === null && input.now.getTime() - last.occurredAt.getTime() < maxShiftMs)
  ) {
    problems.add('alternation');
  }
  for (let index = 1; index < after.length; index += 1) {
    const current = after[index];
    const previous = after[index - 1];
    if (
      current?.kind === 'out' &&
      previous?.kind === 'in' &&
      current.occurredAt.getTime() - previous.occurredAt.getTime() > maxShiftMs
    ) {
      problems.add('shift_too_long');
    }
  }
  if (added.some((event) => event.occurredAt.getTime() > input.now.getTime())) {
    problems.add('in_future');
  }
  const first = after[0];
  if (
    (first !== undefined &&
      input.previousLast !== null &&
      first.occurredAt.getTime() <= input.previousLast.getTime()) ||
    (last !== undefined &&
      input.nextFirst !== null &&
      last.occurredAt.getTime() >= input.nextFirst.getTime())
  ) {
    problems.add('overlaps_adjacent_day');
  }
  if (after.length > DAILY_EVENT_LIMIT) {
    problems.add('daily_limit');
  }
  return SEQUENCE_PROBLEMS.filter((problem) => problems.has(problem));
}

/** The dates a correction may be asked for: from `earliestDate` to `latestDate` (both included). */
export interface CorrectionWindow {
  readonly earliestDate: string;
  readonly latestDate: string;
}

/**
 * The correction window of an employee (ATT-12): from `today − correctionWindowDays`, not before
 * the company's `attendance_start_date` nor the join date, up to today, not after the employment
 * ends. HR corrections (`hr`) are bounded by the employment and today only.
 */
export function correctionWindow(input: {
  readonly today: string;
  readonly windowDays: number;
  readonly attendanceStartDate: string;
  readonly joinDate: string;
  readonly endDate: string | null;
  readonly hr?: boolean;
}): CorrectionWindow {
  const earliest =
    input.hr === true
      ? input.joinDate
      : [addDays(input.today, -input.windowDays), input.attendanceStartDate, input.joinDate].reduce(
          laterDate,
        );
  const latest =
    input.endDate !== null && input.endDate < input.today ? input.endDate : input.today;
  return { earliestDate: earliest, latestDate: latest };
}

export function inWindow(date: string, window: CorrectionWindow): boolean {
  return date >= window.earliestDate && date <= window.latestDate;
}

/** Whether the month's pending and approved corrections reached the limit (`null`: no limit). */
export function monthlyLimitReached(count: number, limit: number | null): boolean {
  return limit !== null && count >= limit;
}

/** The first and last date of the month of `date`. */
export function monthOf(date: string): { from: string; to: string } {
  const from = `${date.slice(0, 7)}-01`;
  const next = addDays(from, 32);
  return { from, to: addDays(`${next.slice(0, 7)}-01`, -1) };
}

const KIND_LABELS: Readonly<Record<Locale, Readonly<Record<ClockEventKind, string>>>> = {
  id: { in: 'Masuk', out: 'Pulang' },
  en: { in: 'In', out: 'Out' },
};

const NEXT_DAY: Readonly<Record<Locale, string>> = { id: ' (+1 hari)', en: ' (+1 day)' };

/** A voided event as the summary names it. */
export interface VoidedEventFact {
  readonly kind: ClockEventKind;
  readonly occurredAt: Date;
  readonly timezone: string;
}

/**
 * The change summary of a correction (ATT-12 cards): "+ Pulang 17:00 · Masuk 08:47 → 08:00". A void
 * and an addition of the same kind make one changed time ("Ubah jam"); other additions get `+` and
 * other voids `−`. Parts follow the order of their first item.
 */
export function changeSummary(
  changes: readonly StoredCorrectionChange[],
  voided: ReadonlyMap<string, VoidedEventFact>,
  locale: Locale,
): string {
  const kinds = KIND_LABELS[locale];
  const timeOf = (eventId: string) => {
    const event = voided.get(eventId);
    return event === undefined
      ? '—'
      : timeOfMinutes(localMinutesOf(event.timezone, event.occurredAt));
  };
  const kindOf = (eventId: string) => voided.get(eventId)?.kind;
  const addTime = (change: { time: string; nextDay: boolean; kind: ClockEventKind }) =>
    `${change.time}${change.kind === 'out' && change.nextDay ? NEXT_DAY[locale] : ''}`;
  const used = new Set<number>();
  const parts: { at: number; text: string }[] = [];
  changes.forEach((change, index) => {
    if (change.action !== 'void' || used.has(index)) {
      return;
    }
    const kind = kindOf(change.eventId);
    const pair = changes.findIndex(
      (other, at) => !used.has(at) && other.action === 'add' && other.kind === kind,
    );
    const partner = changes[pair];
    used.add(index);
    if (kind !== undefined && partner?.action === 'add') {
      used.add(pair);
      parts.push({
        at: Math.min(index, pair),
        text: `${kinds[kind]} ${timeOf(change.eventId)} → ${addTime(partner)}`,
      });
    } else {
      parts.push({
        at: index,
        text: `− ${kind === undefined ? '' : `${kinds[kind]} `}${timeOf(change.eventId)}`,
      });
    }
  });
  changes.forEach((change, index) => {
    if (change.action === 'add' && !used.has(index)) {
      parts.push({ at: index, text: `+ ${kinds[change.kind]} ${addTime(change)}` });
    }
  });
  return parts
    .sort((a, b) => a.at - b.at)
    .map((part) => part.text)
    .join(' · ');
}

/** "8 j 0 m" (id), "8 h 0 m" (en). */
export function durationLabel(minutes: number, locale: Locale): string {
  const hours = Math.floor(minutes / 60);
  return locale === 'id' ? `${hours} j ${minutes % 60} m` : `${hours} h ${minutes % 60} m`;
}

/** "Hadir, 8 j 0 m" or "Tidak lengkap": a day's status with its worked time when there is some. */
export function dayLabel(
  day: { readonly status: AttendanceDayStatus | null; readonly workedMinutes: number },
  locale: Locale,
): string {
  const status = day.status === null ? '—' : REPORT_LABELS[locale].statuses[day.status];
  return day.workedMinutes > 0 ? `${status}, ${durationLabel(day.workedMinutes, locale)}` : status;
}

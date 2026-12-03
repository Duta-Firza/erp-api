import type { IsoWeekday } from '../../db/schema';

/**
 * Local dates and times for attendance (ATT-01 to ATT-04). Dates are `YYYY-MM-DD` strings, times of
 * day `HH:mm`; instants are `Date`s in UTC. Conversions use the IANA timezone of the employee or the
 * company, so they never depend on the server's own timezone.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function localParts(timeZone: string, instant: Date): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((item) => item.type === type)?.value ?? Number.NaN);
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** The local calendar date of `instant` in `timeZone`. */
export function localDateOf(timeZone: string, instant: Date): string {
  const parts = localParts(timeZone, instant);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Minutes since local midnight of `instant` in `timeZone` (0 to 1439). */
export function localMinutesOf(timeZone: string, instant: Date): number {
  const parts = localParts(timeZone, instant);
  return parts.hour * 60 + parts.minute;
}

/** The local hour (0 to 23) of `instant` in `timeZone`. */
export function localHourOf(timeZone: string, instant: Date): number {
  return localParts(timeZone, instant).hour;
}

/** The UTC offset of `timeZone` at `instant`, in minutes (Asia/Jakarta: 420). */
function offsetMinutes(timeZone: string, instant: Date): number {
  const parts = localParts(timeZone, instant);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const wholeSeconds = Math.floor(instant.getTime() / 1000) * 1000;
  return Math.round((asUtc - wholeSeconds) / MINUTE_MS);
}

function dateToUtcMs(date: string): number {
  const match = DATE_PATTERN.exec(date);
  if (match === null) {
    throw new Error(`Not a calendar date: ${date}`);
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function utcMsToDate(ms: number): string {
  const value = new Date(ms);
  return `${pad(value.getUTCFullYear(), 4)}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
}

/** `date` plus `days` calendar days (negative to go back). */
export function addDays(date: string, days: number): string {
  return utcMsToDate(dateToUtcMs(date) + days * DAY_MS);
}

/** Calendar days from `from` to `to` (`to - from`): 0 for the same date. */
export function daysBetween(from: string, to: string): number {
  return Math.round((dateToUtcMs(to) - dateToUtcMs(from)) / DAY_MS);
}

/** The earlier of two calendar dates. */
export function earlierDate(a: string, b: string): string {
  return [a, b].sort()[0] ?? a;
}

/** The later of two calendar dates. */
export function laterDate(a: string, b: string): string {
  return [a, b].sort()[1] ?? b;
}

/** Every date from `from` to `to`, both included. Empty when `to` is before `from`. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

/** The ISO weekday of a calendar date: 1 = Monday ... 7 = Sunday. */
export function isoWeekdayOf(date: string): IsoWeekday {
  const day = new Date(dateToUtcMs(date)).getUTCDay();
  return (day === 0 ? 7 : day) as IsoWeekday;
}

/** Minutes since midnight of an `HH:mm` time of day. */
export function minutesOfTime(time: string): number {
  const match = TIME_PATTERN.exec(time);
  if (match === null) {
    throw new Error(`Not a time of day: ${time}`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/** `HH:mm` of minutes since midnight (0 to 1439). */
export function timeOfMinutes(minutes: number): string {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Whether `value` is an `HH:mm` time of day (00:00 to 23:59). */
export function isTimeOfDay(value: string): boolean {
  return TIME_PATTERN.test(value);
}

/**
 * The instant at which the local clock in `timeZone` shows `date` and `minutes` past midnight (the
 * Indonesian zones have no daylight saving time, but the conversion does not rely on it).
 */
export function zonedInstant(date: string, minutes: number, timeZone: string): Date {
  const naive = dateToUtcMs(date) + minutes * MINUTE_MS;
  const first = offsetMinutes(timeZone, new Date(naive));
  let candidate = naive - first * MINUTE_MS;
  const second = offsetMinutes(timeZone, new Date(candidate));
  if (second !== first) {
    candidate = naive - second * MINUTE_MS;
  }
  return new Date(candidate);
}

/** The first and last date of a calendar year. */
export function yearBounds(year: number): { from: string; to: string } {
  return { from: `${pad(year, 4)}-01-01`, to: `${pad(year, 4)}-12-31` };
}

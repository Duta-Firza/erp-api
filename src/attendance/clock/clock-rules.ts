import { createHash } from 'node:crypto';
import type { AttendanceEventFlag, ClockEventKind, WorkArrangement } from '../../db/schema';
import type { AttendancePolicy } from '../policy/policy-rules';
import type { ScheduleDay } from '../schedules/schedule-rules';
import { minutesOfTime, zonedInstant } from '../time/local-time';

/** At most this many clock events per attendance day (ATT-04, `DAILY_EVENT_LIMIT`). */
export const DAILY_EVENT_LIMIT = 20;

/**
 * The version of the consent text (ATT-04). The text lives in the web app; a new version here asks
 * every employee for consent again.
 */
export const CONSENT_VERSION = 1;

/** Mean Earth radius (IUGG), in metres. */
const EARTH_RADIUS_M = 6_371_008.8;

export interface Coordinates {
  readonly latitude: number;
  readonly longitude: number;
}

/** Coordinates are kept with 6 decimals, about 0.1 m (ATT-04). */
export function roundCoordinate(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** The great-circle distance between two points, in metres (haversine). */
export function haversineMeters(a: Coordinates, b: Coordinates): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.latitude)) * Math.cos(toRadians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** An active work location as matching sees it. */
export interface LocationCandidate extends Coordinates {
  readonly id: string;
  readonly radiusM: number;
}

export interface NearestLocation<T extends LocationCandidate = LocationCandidate> {
  readonly location: T;
  /** Whole metres. */
  readonly distanceM: number;
  /** `distance_m <= radius_m`. */
  readonly within: boolean;
}

/**
 * The nearest of the company's active work locations (ATT-04), or `null` without locations.
 * Overlapping circles are allowed: the nearest wins.
 */
export function nearestLocation<T extends LocationCandidate>(
  point: Coordinates,
  locations: readonly T[],
): NearestLocation<T> | null {
  let best: NearestLocation<T> | null = null;
  for (const location of locations) {
    const distanceM = Math.round(haversineMeters(point, location));
    if (best === null || distanceM < best.distanceM) {
      best = { location, distanceM, within: distanceM <= location.radiusM };
    }
  }
  return best;
}

/** The flags of a clock event under the policy (ATT-04). Flags never block. */
export function eventFlags(input: {
  readonly policy: Pick<
    AttendancePolicy,
    'locationMode' | 'flaggedArrangements' | 'accuracyThresholdM'
  >;
  readonly arrangement: WorkArrangement;
  readonly location: { readonly accuracyM: number } | null;
  readonly nearest: NearestLocation | null;
}): AttendanceEventFlag[] {
  const flags: AttendanceEventFlag[] = [];
  if (input.location === null) {
    flags.push('no_location');
    return flags;
  }
  if (
    input.policy.locationMode === 'flag' &&
    input.policy.flaggedArrangements.includes(input.arrangement) &&
    input.nearest !== null &&
    !input.nearest.within
  ) {
    flags.push('outside_location');
  }
  if (input.location.accuracyM > input.policy.accuracyThresholdM) {
    flags.push('low_accuracy');
  }
  return flags;
}

/** A stored clock event, as the state machine sees it. */
export interface ClockEventFact {
  readonly kind: ClockEventKind;
  readonly occurredAt: Date;
  readonly localDate: string;
  readonly timezone: string;
}

/**
 * The open clock-in (ATT-04): the employee's latest event, when it is an `in` less than
 * `maxShiftHours` old. An older open clock-in does not block a new one (that day becomes
 * incomplete, ATT-11).
 */
export function openClockIn<T extends ClockEventFact>(
  latest: T | undefined,
  now: Date,
  maxShiftHours: number,
): T | null {
  if (latest === undefined || latest.kind !== 'in') {
    return null;
  }
  return now.getTime() - latest.occurredAt.getTime() < maxShiftHours * 3_600_000 ? latest : null;
}

export type ClockState = 'not_clocked_in' | 'clocked_in' | 'clocked_out';

/** The Today card state: clocked in while a clock-in is open, out after the day's last `out`. */
export function clockState(
  open: ClockEventFact | null,
  dayEvents: readonly ClockEventFact[],
): ClockState {
  if (open !== null) {
    return 'clocked_in';
  }
  return dayEvents.at(-1)?.kind === 'out' ? 'clocked_out' : 'not_clocked_in';
}

/**
 * Why a clock event is refused by the state machine, or `null`: a clock-in while one is open
 * (`ALREADY_CLOCKED_IN`), a clock-out with nothing open (`NOT_CLOCKED_IN`).
 */
export function transitionProblem(
  kind: ClockEventKind,
  open: ClockEventFact | null,
): 'ALREADY_CLOCKED_IN' | 'NOT_CLOCKED_IN' | null {
  if (kind === 'in' && open !== null) {
    return 'ALREADY_CLOCKED_IN';
  }
  if (kind === 'out' && open === null) {
    return 'NOT_CLOCKED_IN';
  }
  return null;
}

/**
 * The earliest clock-in of a day (ATT-03 `clockInEarlyMinutes`): the start of a fixed working day
 * minus the allowance, as an instant. `null` when no limit applies: no limit set, a flexible
 * schedule, or a day the employee is not expected to work (a day off, a holiday).
 */
export function earliestClockIn(input: {
  readonly scheduleType: 'fixed' | 'flexible';
  readonly day: ScheduleDay;
  readonly expectedToWork: boolean;
  readonly date: string;
  readonly timeZone: string;
  readonly clockInEarlyMinutes: number | null;
}): Date | null {
  if (
    input.clockInEarlyMinutes === null ||
    input.scheduleType !== 'fixed' ||
    !input.expectedToWork ||
    !input.day.working ||
    input.day.start === null
  ) {
    return null;
  }
  return zonedInstant(
    input.date,
    minutesOfTime(input.day.start) - input.clockInEarlyMinutes,
    input.timeZone,
  );
}

/** Whether an employment covers a local date (joined on or before it, not ended before it). */
export function employedOn(
  employment: { readonly joinDate: string; readonly endDate: string | null },
  date: string,
): boolean {
  return employment.joinDate <= date && (employment.endDate === null || employment.endDate >= date);
}

/**
 * The SHA-256 of a clock request's payload, to tell a replay (same key, same payload) from a reused
 * key (same key, another payload). Keys are sorted, so the hash does not depend on their order.
 */
export function requestHash(payload: unknown): Buffer {
  return createHash('sha256').update(canonicalJson(payload)).digest();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The longest clock offset an offline event may carry, either way (ATT-06): 24 hours. */
export const MAX_CLOCK_OFFSET_MS = 24 * 3_600_000;

/** How far in the future a corrected offline time may be (ATT-06): 5 minutes. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

/** The corrected time of an offline event: the device time plus the last known clock offset. */
export function offlineOccurredAt(deviceTime: string, clockOffsetMs: number): Date {
  return new Date(Date.parse(deviceTime) + clockOffsetMs);
}

/**
 * Why an offline event's corrected time is refused (ATT-06), or `null`: more than 5 minutes in the
 * future (`DEVICE_TIME_INVALID`), or older than `offlineMaxAgeHours` (`OFFLINE_EVENT_TOO_OLD`).
 */
export function offlineTimeProblem(
  occurredAt: Date,
  now: Date,
  offlineMaxAgeHours: number,
): 'DEVICE_TIME_INVALID' | 'OFFLINE_EVENT_TOO_OLD' | null {
  if (
    Number.isNaN(occurredAt.getTime()) ||
    occurredAt.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS
  ) {
    return 'DEVICE_TIME_INVALID';
  }
  if (now.getTime() - occurredAt.getTime() > offlineMaxAgeHours * 3_600_000) {
    return 'OFFLINE_EVENT_TOO_OLD';
  }
  return null;
}

/**
 * Why an offline event breaks the in/out alternation with the events around its corrected time
 * (ATT-06), or `null`. `open` is the clock-in open at that time (`openClockIn` of the event just
 * before it); `next` is the event just after it.
 *
 * - a clock-in while another is open, or right before a clock-out, is `OFFLINE_EVENT_CONFLICT`;
 * - a clock-out joins the clock-in open at its time (`NOT_CLOCKED_IN` without one), and is
 *   `OFFLINE_EVENT_CONFLICT` right before another clock-out.
 *
 * A clock-in right before another clock-in is accepted: events are sent one at a time, in order,
 * so its clock-out may still be on its way.
 */
export function offlineTransitionProblem(
  kind: ClockEventKind,
  open: ClockEventFact | null,
  next: ClockEventFact | undefined,
): 'OFFLINE_EVENT_CONFLICT' | 'NOT_CLOCKED_IN' | null {
  if (kind === 'in') {
    return open !== null || next?.kind === 'out' ? 'OFFLINE_EVENT_CONFLICT' : null;
  }
  if (open === null) {
    return 'NOT_CLOCKED_IN';
  }
  return next?.kind === 'out' ? 'OFFLINE_EVENT_CONFLICT' : null;
}

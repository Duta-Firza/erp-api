import { ProblemException } from '../../common/problem/problem.exception';
import { type LocationMode, WORK_ARRANGEMENTS, type WorkArrangement } from '../../db/schema';

/** The settings of a company's attendance policy (ATT-03) that have fixed defaults. */
export interface AttendancePolicySettings {
  /** A clock event needs coordinates (`LOCATION_REQUIRED`); off: events without get `no_location`. */
  readonly requireLocation: boolean;
  /** `record`: store the distance only. `flag`: events outside every location are flagged. */
  readonly locationMode: LocationMode;
  /** Whose events are flagged outside a location. */
  readonly flaggedArrangements: readonly WorkArrangement[];
  /** A flagged event needs a note (`NOTE_REQUIRED`). */
  readonly noteRequiredWhenFlagged: boolean;
  /** Worse accuracy adds `low_accuracy`. 10 to 1000 m. */
  readonly accuracyThresholdM: number;
  /** Fixed schedules: the earliest clock-in, minutes before the start. `null`: no limit. */
  readonly clockInEarlyMinutes: number | null;
  /** How long a clock-in stays open for its clock-out. 4 to 24. */
  readonly maxShiftHours: number;
  /** Whether offline clock events are accepted (ATT-06). */
  readonly allowOffline: boolean;
  /** The oldest offline event accepted on sync (ATT-06). 1 to 168. */
  readonly offlineMaxAgeHours: number;
  /** After this, location data is removed from clock events. 90 to 1825. */
  readonly locationRetentionDays: number;
  /**
   * ATT-11: minutes after the expected end of a day with an open clock-in before the clock-out
   * reminder email. 15 to 480; `null`: no reminders.
   */
  readonly clockOutReminderMinutes: number | null;
  /** ATT-12: how many days back an employee may ask for a correction. 1 to 60. */
  readonly correctionWindowDays: number;
  /** ATT-12: pending and approved corrections per employee and month. 1 to 31; `null`: no limit. */
  readonly correctionMonthlyLimit: number | null;
}

/** The attendance policy of a company (ATT-03, ATT-07), as services and the API use it. */
export interface AttendancePolicy extends AttendancePolicySettings {
  /**
   * ATT-07: from this local date on, every employee gets a row per day (`pending`, `absent`, ...);
   * earlier days only when they have clock events.
   */
  readonly attendanceStartDate: string;
}

/** The defaults the owner approved (ATT-03). `GET` falls back to them when the row is missing. */
export const POLICY_DEFAULTS: AttendancePolicySettings = {
  requireLocation: true,
  locationMode: 'flag',
  flaggedArrangements: ['office'],
  noteRequiredWhenFlagged: false,
  accuracyThresholdM: 100,
  clockInEarlyMinutes: 120,
  maxShiftHours: 16,
  allowOffline: true,
  offlineMaxAgeHours: 72,
  locationRetentionDays: 365,
  clockOutReminderMinutes: 60,
  correctionWindowDays: 7,
  correctionMonthlyLimit: null,
};

/** The ranges of the numeric fields (ATT-03). */
export const POLICY_RANGES = {
  accuracyThresholdM: { min: 10, max: 1000 },
  clockInEarlyMinutes: { min: 0, max: 720 },
  maxShiftHours: { min: 4, max: 24 },
  offlineMaxAgeHours: { min: 1, max: 168 },
  locationRetentionDays: { min: 90, max: 1825 },
  clockOutReminderMinutes: { min: 15, max: 480 },
  correctionWindowDays: { min: 1, max: 60 },
  correctionMonthlyLimit: { min: 1, max: 31 },
} as const;

/** Distinct arrangements in their canonical order (office, remote, hybrid, field). */
export function normalizeArrangements(arrangements: readonly WorkArrangement[]): WorkArrangement[] {
  return WORK_ARRANGEMENTS.filter((arrangement) => arrangements.includes(arrangement));
}

/**
 * `422 LOCATION_MODE_NOT_AVAILABLE` for `enforce`: refusing clock events outside every location
 * needs the native app, which is out of scope.
 */
export function requireAvailableLocationMode(mode: string | undefined): void {
  if (mode === 'enforce') {
    throw new ProblemException({
      status: 422,
      code: 'LOCATION_MODE_NOT_AVAILABLE',
      detail: 'Enforcing work locations needs the native app.',
      errors: [
        {
          path: 'locationMode',
          code: 'LOCATION_MODE_NOT_AVAILABLE',
          message: 'Use record or flag',
        },
      ],
    });
  }
}

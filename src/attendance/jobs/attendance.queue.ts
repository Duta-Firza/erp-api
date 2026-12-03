/** Queue for attendance housekeeping. */
export const ATTENDANCE_QUEUE = 'attendance';

export const AttendanceJob = {
  /**
   * Hourly (ATT-04): removes location data from clock events older than each company's retention
   * period. Each run handles the companies whose local hour is 02.
   */
  AnonymizeLocations: 'attendance.location.anonymize',
  /**
   * Hourly (ATT-05): the daily geocoding sweep of the companies whose local hour is 03 (re-queue
   * unresolved events of the last 7 days, purge old cache rows, audit the counts).
   */
  GeocodeSweep: 'attendance.geocode.sweep',
  /**
   * Every 15 minutes (ATT-11): one clock-out reminder email for each open day past its expected
   * end plus the company's `clockOutReminderMinutes`.
   */
  ClockOutRemind: 'attendance.clockout.remind',
} as const;

/** `{}` for the scheduled runs, or `{ companyId }` to anonymize one company now. */
export type AnonymizeLocationsData = Record<string, never> | { readonly companyId: string };

export interface AnonymizeLocationsResult {
  readonly companies: number;
  readonly anonymized: number;
}

/** The local hour at which a company's location data is anonymized. */
export const ANONYMIZE_LOCAL_HOUR = 2;

/** The scheduler ID and repeat options: every hour, on the hour (UTC). */
export const ANONYMIZE_SCHEDULE = {
  id: AttendanceJob.AnonymizeLocations,
  repeat: { pattern: '0 * * * *', tz: 'UTC' },
} as const;

/** The scheduler ID and repeat options of the geocoding sweep: every hour, on the hour (UTC). */
export const GEOCODE_SWEEP_SCHEDULE = {
  id: AttendanceJob.GeocodeSweep,
  repeat: { pattern: '0 * * * *', tz: 'UTC' },
} as const;

/** `{}` for the scheduled runs, or `{ companyId }` to sweep one company now. */
export type GeocodeSweepData = Record<string, never> | { readonly companyId: string };

/** The scheduler ID and repeat options of the clock-out reminder: every 15 minutes (UTC). */
export const CLOCK_OUT_REMIND_SCHEDULE = {
  id: AttendanceJob.ClockOutRemind,
  repeat: { pattern: '*/15 * * * *', tz: 'UTC' },
} as const;

/** `{}` for the scheduled runs, or `{ companyId }` to check one company now. */
export type ClockOutRemindData = Record<string, never> | { readonly companyId: string };

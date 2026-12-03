/** Queue for attendance housekeeping. */
export const ATTENDANCE_QUEUE = 'attendance';

export const AttendanceJob = {
  /**
   * Hourly (ATT-04): removes location data from clock events older than each company's retention
   * period. Each run handles the companies whose local hour is 02.
   */
  AnonymizeLocations: 'attendance.location.anonymize',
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

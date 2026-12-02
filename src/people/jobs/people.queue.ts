import { TIMEZONES, type Timezone } from '../../db/schema';

/** Queue for people housekeeping. */
export const PEOPLE_QUEUE = 'people';

export const PeopleJob = {
  /**
   * Daily at local midnight (PPL-01): closes the employments whose end date has passed. One
   * schedule per company timezone; each run handles the companies in that timezone.
   */
  CloseEmployments: 'people.employments.close',
} as const;

/** `{ timeZone }` for the scheduled runs, or `{ companyId }` to close one company. */
export type CloseEmploymentsData = { readonly timeZone: Timezone } | { readonly companyId: string };

export interface CloseEmploymentsResult {
  readonly companies: number;
  readonly closed: number;
}

/** The scheduler ID and repeat options of the run for one timezone: 00:00 local time. */
export function closeEmploymentsSchedule(timeZone: Timezone) {
  return {
    id: `${PeopleJob.CloseEmployments}:${timeZone}`,
    repeat: { pattern: '0 0 * * *', tz: timeZone },
  } as const;
}

export const CLOSE_EMPLOYMENTS_TIMEZONES: readonly Timezone[] = TIMEZONES;

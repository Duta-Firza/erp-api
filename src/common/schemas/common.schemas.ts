import { z } from 'zod';
import { LOCALES, TIMEZONES } from '../../db/schema';

/** UI language. `id` (Indonesian) is the default. */
export const localeSchema = z.enum(LOCALES).meta({ id: 'Locale' });

/** The IANA timezones the group and its companies may use. */
export const timezoneSchema = z.enum(TIMEZONES).meta({ id: 'Timezone' });

/** An instant in UTC, ISO 8601 (`2026-12-01T01:30:00.000Z`). */
export const instantSchema = z.iso.datetime();

/** A calendar date, `YYYY-MM-DD` (a local date, never an instant). */
export const calendarDateSchema = z.iso.date().meta({ example: '2026-12-25' });

/** A boolean query parameter: `true` or `false`. */
export const booleanQuerySchema = z.enum(['true', 'false']).transform((value) => value === 'true');

/** Free-text address: trimmed, at most 500 characters, empty means none. */
export const addressInputSchema = z
  .string()
  .trim()
  .max(500)
  .transform((value) => (value === '' ? null : value));

/** A search term for list endpoints. */
export const searchQuerySchema = z.string().trim().max(100);

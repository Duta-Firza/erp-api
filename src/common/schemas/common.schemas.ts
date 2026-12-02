import { z } from 'zod';
import { LOCALES, TIMEZONES } from '../../db/schema';

/** UI language. `id` (Indonesian) is the default. */
export const localeSchema = z.enum(LOCALES).meta({ id: 'Locale' });

/** The IANA timezones the group and its companies may use. */
export const timezoneSchema = z.enum(TIMEZONES).meta({ id: 'Timezone' });

/** An instant in UTC, ISO 8601 (`2026-12-01T01:30:00.000Z`). */
export const instantSchema = z.iso.datetime();

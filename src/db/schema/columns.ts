import { customType, timestamp } from 'drizzle-orm/pg-core';

/** Case-insensitive text (the `citext` extension from the baseline migration). */
export const citext = customType<{ data: string }>({ dataType: () => 'citext' });

/** Binary data, for example SHA-256 token hashes. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/** `timestamptz`, read as a `Date`. Every instant is stored in UTC. */
export const timestamptz = () => timestamp({ withTimezone: true, mode: 'date' });

/** The values PostgreSQL accepts for company and group timezones (Indonesia's three zones). */
export const TIMEZONES = ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura'] as const;
export type Timezone = (typeof TIMEZONES)[number];

/** UI languages. `id` is the default. */
export const LOCALES = ['id', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

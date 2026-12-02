import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { localeSchema, timezoneSchema } from '../../common/schemas/common.schemas';
import { ISO_WEEKDAYS } from '../../db/schema';

export const isoWeekdaySchema = z
  .union(ISO_WEEKDAYS.map((day) => z.literal(day)))
  .meta({ id: 'IsoWeekday', description: 'ISO weekday: 1 = Monday ... 7 = Sunday.' });

export const companySettingsSchema = z
  .object({
    workWeek: z.array(isoWeekdaySchema).meta({
      description: 'Working days, distinct and ascending. Default Monday to Friday.',
    }),
    timezone: timezoneSchema.meta({ description: 'Stored on the company (defaultTimezone).' }),
    defaultLocale: localeSchema.meta({
      description: 'Language of accounts created later in this company.',
    }),
  })
  .meta({ id: 'CompanySettings', description: "The active company's settings (ORG-07)." });

export const updateCompanySettingsSchema = z
  .strictObject({
    workWeek: z.array(isoWeekdaySchema).max(7).optional().meta({
      description: 'Duplicates are dropped and the days sorted. Empty: 422 WORK_WEEK_EMPTY.',
    }),
    timezone: timezoneSchema.optional(),
    defaultLocale: localeSchema.optional(),
  })
  .meta({ id: 'UpdateCompanySettingsRequest', description: 'Only the fields to change.' });

export class CompanySettingsDto extends createZodDto(companySettingsSchema) {}
export class UpdateCompanySettingsDto extends createZodDto(updateCompanySettingsSchema) {}

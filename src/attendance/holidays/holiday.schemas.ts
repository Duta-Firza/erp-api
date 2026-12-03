import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  booleanQuerySchema,
  calendarDateSchema,
  instantSchema,
} from '../../common/schemas/common.schemas';
import { GROUP_HOLIDAY_TYPES, HOLIDAY_TYPES, type HolidayRow } from '../../db/schema';
import type { CalendarEntry } from './holiday-rules';

export const holidayTypeSchema = z.enum(HOLIDAY_TYPES).meta({
  id: 'HolidayType',
  description: '`national` and `collective_leave` (group calendar) or `company`.',
});
export const groupHolidayTypeSchema = z.enum(GROUP_HOLIDAY_TYPES).meta({ id: 'GroupHolidayType' });
export const holidayScopeSchema = z
  .enum(['group', 'company'])
  .meta({ id: 'HolidayScope', description: 'The group calendar or the company calendar.' });

const holidayNameSchema = z.string().trim().min(2).max(100);
const yearQuerySchema = z.coerce.number().int().min(2000).max(2100).meta({
  description: 'Defaults to the current year in the company timezone (group: the group timezone).',
});

export const holidaySchema = z
  .object({
    id: z.uuid(),
    date: calendarDateSchema,
    name: z.string(),
    type: holidayTypeSchema,
    scope: holidayScopeSchema,
    archivedAt: instantSchema.nullable(),
    createdAt: instantSchema,
    updatedAt: instantSchema,
  })
  .meta({ id: 'Holiday', description: 'One holiday date of the group or a company calendar.' });

export const holidayListSchema = z
  .object({ year: z.number().int(), data: z.array(holidaySchema) })
  .meta({ id: 'HolidayList', description: 'The holidays of one year, sorted by date.' });

export const holidayBatchSchema = z
  .object({ data: z.array(holidaySchema) })
  .meta({ id: 'HolidayBatch', description: 'The rows created, one per date.' });

export const holidayCalendarEntrySchema = z
  .object({
    id: z.uuid(),
    date: calendarDateSchema,
    name: z.string(),
    type: holidayTypeSchema,
    scope: holidayScopeSchema,
    observed: z.boolean().meta({
      description:
        'Whether the company is off that day. False for a group holiday the company works on.',
    }),
    exclusionReason: z.string().nullable().meta({
      description: 'Why the company works on this group holiday, when it does.',
    }),
    archivedAt: instantSchema.nullable().meta({
      description: 'Set only for archived company holidays (includeArchived=true).',
    }),
  })
  .meta({ id: 'HolidayCalendarEntry' });

export const holidayCalendarSchema = z
  .object({ year: z.number().int(), data: z.array(holidayCalendarEntrySchema) })
  .meta({
    id: 'HolidayCalendar',
    description:
      'The effective company calendar: group holidays with their observance, and company holidays.',
  });

export const groupHolidaysQuerySchema = z
  .strictObject({
    year: yearQuerySchema.optional(),
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
  })
  .meta({ id: 'ListGroupHolidaysQuery' });

export const holidaysQuerySchema = z
  .strictObject({
    year: yearQuerySchema.optional(),
    includeArchived: booleanQuerySchema.optional().meta({
      description: 'Also archived company holidays (to restore them). Default false.',
    }),
  })
  .meta({ id: 'ListHolidaysQuery' });

export const createGroupHolidaysSchema = z
  .strictObject({
    name: holidayNameSchema,
    type: groupHolidayTypeSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.optional().meta({
      description: 'For a range: one row per date, at most 31 days (HOLIDAY_RANGE_TOO_LONG).',
    }),
  })
  .meta({ id: 'CreateGroupHolidaysRequest' });

export const updateGroupHolidaySchema = z
  .strictObject({
    name: holidayNameSchema.optional(),
    date: calendarDateSchema.optional(),
    type: groupHolidayTypeSchema.optional(),
  })
  .meta({ id: 'UpdateGroupHolidayRequest', description: 'Only the fields to change.' });

export const createHolidaysSchema = z
  .strictObject({
    name: holidayNameSchema,
    startDate: calendarDateSchema,
    endDate: calendarDateSchema.optional().meta({
      description: 'For a range: one row per date, at most 31 days (HOLIDAY_RANGE_TOO_LONG).',
    }),
  })
  .meta({ id: 'CreateHolidaysRequest' });

export const updateHolidaySchema = z
  .strictObject({ name: holidayNameSchema.optional(), date: calendarDateSchema.optional() })
  .meta({ id: 'UpdateHolidayRequest', description: 'Only the fields to change.' });

export const holidayObservanceSchema = z
  .strictObject({
    observed: z.boolean().meta({ description: 'False: the company works on this group holiday.' }),
    reason: z
      .string()
      .trim()
      .max(200)
      .nullable()
      .optional()
      .transform((value) => (value === '' || value === undefined ? null : value))
      .meta({ description: 'Why the company works that day. Ignored when observed is true.' }),
  })
  .meta({ id: 'SetHolidayObservanceRequest' });

export const holidayIdParamSchema = z.strictObject({ id: z.uuid() });

export class HolidayDto extends createZodDto(holidaySchema) {}
export class HolidayListDto extends createZodDto(holidayListSchema) {}
export class HolidayBatchDto extends createZodDto(holidayBatchSchema) {}
export class HolidayCalendarDto extends createZodDto(holidayCalendarSchema) {}
export class GroupHolidaysQueryDto extends createZodDto(groupHolidaysQuerySchema) {}
export class HolidaysQueryDto extends createZodDto(holidaysQuerySchema) {}
export class CreateGroupHolidaysDto extends createZodDto(createGroupHolidaysSchema) {}
export class UpdateGroupHolidayDto extends createZodDto(updateGroupHolidaySchema) {}
export class CreateHolidaysDto extends createZodDto(createHolidaysSchema) {}
export class UpdateHolidayDto extends createZodDto(updateHolidaySchema) {}
export class HolidayObservanceDto extends createZodDto(holidayObservanceSchema) {}
export class HolidayIdParamDto extends createZodDto(holidayIdParamSchema) {}

export function toHoliday(row: HolidayRow) {
  return {
    id: row.id,
    date: row.date,
    name: row.name,
    type: row.type,
    scope: row.companyId === null ? ('group' as const) : ('company' as const),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toCalendarEntry(entry: CalendarEntry) {
  return {
    id: entry.id,
    date: entry.date,
    name: entry.name,
    type: entry.type,
    scope: entry.scope,
    observed: entry.observed,
    exclusionReason: entry.exclusionReason,
    archivedAt: entry.archivedAt?.toISOString() ?? null,
  };
}

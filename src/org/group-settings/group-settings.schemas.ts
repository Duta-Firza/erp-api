import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema, localeSchema, timezoneSchema } from '../../common/schemas/common.schemas';

export const brandingSchema = z
  .object({
    groupName: z.string(),
    logoUrl: z.string().nullable().meta({ description: 'Null until logos can be uploaded.' }),
    defaultLocale: localeSchema,
  })
  .meta({ id: 'Branding', description: 'What the login page shows before anyone signs in.' });

export const groupSettingsSchema = z
  .object({
    name: z.string(),
    logoFileId: z.uuid().nullable(),
    logoUrl: z.string().nullable(),
    defaultTimezone: timezoneSchema,
    defaultLocale: localeSchema,
    updatedAt: instantSchema,
    updatedBy: z.uuid().nullable().meta({ description: 'Null when set by the CLI.' }),
  })
  .meta({ id: 'GroupSettings' });

export const updateGroupSettingsSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(100).optional(),
    defaultTimezone: timezoneSchema.optional(),
    defaultLocale: localeSchema.optional(),
  })
  .meta({
    id: 'UpdateGroupSettingsRequest',
    description: 'Only the fields to change. `logoFileId` is accepted once file storage exists.',
  });

export class BrandingDto extends createZodDto(brandingSchema) {}
export class GroupSettingsDto extends createZodDto(groupSettingsSchema) {}
export class UpdateGroupSettingsDto extends createZodDto(updateGroupSettingsSchema) {}

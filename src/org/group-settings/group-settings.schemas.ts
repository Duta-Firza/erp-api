import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema, localeSchema, timezoneSchema } from '../../common/schemas/common.schemas';

export const brandingSchema = z
  .object({
    groupName: z.string(),
    logoUrl: z.string().nullable().meta({
      description: 'Presigned image URL of the group logo, valid for 5 minutes. Null without one.',
    }),
    defaultLocale: localeSchema,
  })
  .meta({ id: 'Branding', description: 'What the login page shows before anyone signs in.' });

export const groupSettingsSchema = z
  .object({
    name: z.string(),
    logoFileId: z.uuid().nullable(),
    logoUrl: z.string().nullable().meta({ description: 'Presigned, valid for 5 minutes.' }),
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
    logoFileId: z
      .uuid()
      .nullable()
      .optional()
      .meta({
        description:
          'A completed group_logo upload (FILE_NOT_FOUND), or null to remove the logo. The ' +
          'previous logo is deleted.',
      }),
  })
  .meta({ id: 'UpdateGroupSettingsRequest', description: 'Only the fields to change.' });

export class BrandingDto extends createZodDto(brandingSchema) {}
export class GroupSettingsDto extends createZodDto(groupSettingsSchema) {}
export class UpdateGroupSettingsDto extends createZodDto(updateGroupSettingsSchema) {}

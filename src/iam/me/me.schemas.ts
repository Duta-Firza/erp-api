import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { localeSchema } from '../../common/schemas/common.schemas';
import { COMPANY_STATUSES } from '../../db/schema';
import { permissionCodeSchema, roleCodeSchema } from '../access/access.schemas';
import { userSummarySchema } from '../auth/auth.schemas';
import { fullNameInput, phoneInput } from '../users/person-data';

export const meUserSchema = userSummarySchema
  .extend({
    phone: z.string().nullable().meta({ description: 'E.164.' }),
    showPhoneInDirectory: z.boolean().meta({
      description: 'Whether the employee directory shows the phone (off by default).',
    }),
  })
  .meta({
    id: 'MeUser',
    description: 'The signed-in user’s own profile, the same in every company (PPL-05).',
  });

export const meCompanySchema = z
  .object({
    id: z.uuid(),
    code: z.string().meta({ description: 'Upper case. Use it lower case in URLs.' }),
    displayName: z.string(),
    brandColor: z.string().nullable(),
    logoUrl: z.string().nullable().meta({
      description: 'Presigned logo URL for the switcher, valid for 5 minutes. Null without one.',
    }),
    status: z
      .enum(COMPANY_STATUSES)
      .meta({ description: 'Archived only for a Group Super Admin.' }),
    roles: z.array(roleCodeSchema).meta({ description: 'The user’s company role codes there.' }),
    permissions: z.array(permissionCodeSchema).meta({
      description: 'Effective permissions there: its company roles plus group-granted ones.',
    }),
    canApprove: z.boolean().meta({
      description:
        'APR-02: show the "Persetujuan" tab there (any approval step of the user, active direct ' +
        'reports, a role, position or named-user slot in a flow, or approvals.request.read). ' +
        'Display only.',
    }),
  })
  .meta({ id: 'MeCompany', description: 'A company the user can open.' });

export const meResponseSchema = z
  .object({
    user: meUserSchema,
    groupRoles: z.array(roleCodeSchema).meta({ description: 'Group role codes.' }),
    groupPermissions: z.array(permissionCodeSchema).meta({
      description:
        'Permissions from group roles (every permission for a Group Super Admin). Company ' +
        'permissions here apply in every company.',
    }),
    defaultCompanyId: z
      .uuid()
      .nullable()
      .meta({
        description:
          'The default company (PPL-02): `/` opens it on a device without a last-used company. ' +
          'Always one of `companies`; a default the user can no longer open is cleared.',
      }),
    mfa: z
      .object({
        enabled: z.boolean().meta({ description: 'Two-step verification is on.' }),
        required: z.boolean().meta({
          description:
            'A role requires it: any group role, or company_admin or hr_admin in any company.',
        }),
        setupRequired: z.boolean().meta({
          description:
            'Required, enforced and not on yet: everything outside the setup allowlist answers ' +
            '403 MFA_SETUP_REQUIRED. Send the user to /two-factor-setup.',
        }),
      })
      .meta({ id: 'MeMfa', description: 'Two-step verification (OPS-05).' }),
    companies: z.array(meCompanySchema),
  })
  .meta({ id: 'MeResponse', description: 'The signed-in user, their roles and their companies.' });

export const updateMeSchema = z
  .strictObject({
    fullName: fullNameInput.optional().meta({ description: '2 to 120 characters.' }),
    phone: phoneInput.nullable().optional().meta({
      description: 'Stored as E.164 (08... becomes +628...). Null or an empty string clears it.',
    }),
    locale: localeSchema.optional().meta({
      description: 'The UI and email language after sign-in.',
    }),
    avatarFileId: z
      .uuid()
      .nullable()
      .optional()
      .meta({
        description:
          'A completed avatar upload of yours, not used yet (FILE_NOT_FOUND otherwise). Null ' +
          'removes the photo. A replaced or removed photo is deleted.',
      }),
    showPhoneInDirectory: z.boolean().optional().meta({
      description: 'Show the phone in the employee directory.',
    }),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: 'Send at least one field',
  })
  .meta({ id: 'UpdateMeRequest', description: 'Only the fields to change; at least one.' });

export const setDefaultCompanySchema = z
  .strictObject({
    companyId: z.uuid().nullable().meta({
      description: 'A company of `GET /me` `companies` (COMPANY_NOT_AVAILABLE), or null to clear.',
    }),
  })
  .meta({ id: 'SetDefaultCompanyRequest' });

export class MeResponseDto extends createZodDto(meResponseSchema) {}
export class SetDefaultCompanyDto extends createZodDto(setDefaultCompanySchema) {}
export class MeUserDto extends createZodDto(meUserSchema) {}
export class UpdateMeDto extends createZodDto(updateMeSchema) {}

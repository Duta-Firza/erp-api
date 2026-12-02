import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { COMPANY_STATUSES } from '../../db/schema';
import { PERMISSION_CODES, ROLE_CODES } from '../access/permission-catalog';
import { userSummarySchema } from '../auth/auth.schemas';

export const roleCodeSchema = z.enum(ROLE_CODES).meta({ id: 'RoleCode' });
export const permissionCodeSchema = z.enum(PERMISSION_CODES).meta({ id: 'PermissionCode' });

export const meCompanySchema = z
  .object({
    id: z.uuid(),
    code: z.string().meta({ description: 'Upper case. Use it lower case in URLs.' }),
    displayName: z.string(),
    brandColor: z.string().nullable(),
    status: z
      .enum(COMPANY_STATUSES)
      .meta({ description: 'Archived only for a Group Super Admin.' }),
    roles: z.array(roleCodeSchema).meta({ description: 'The user’s company role codes there.' }),
    permissions: z.array(permissionCodeSchema).meta({
      description: 'Effective permissions there: its company roles plus group-granted ones.',
    }),
  })
  .meta({ id: 'MeCompany', description: 'A company the user can open.' });

export const meResponseSchema = z
  .object({
    user: userSummarySchema,
    groupRoles: z.array(roleCodeSchema).meta({ description: 'Group role codes.' }),
    groupPermissions: z.array(permissionCodeSchema).meta({
      description:
        'Permissions from group roles (every permission for a Group Super Admin). Company ' +
        'permissions here apply in every company.',
    }),
    companies: z.array(meCompanySchema),
  })
  .meta({ id: 'MeResponse', description: 'The signed-in user, their roles and their companies.' });

export class MeResponseDto extends createZodDto(meResponseSchema) {}

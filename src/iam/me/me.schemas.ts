import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { COMPANY_STATUSES } from '../../db/schema';
import { userSummarySchema } from '../auth/auth.schemas';

export const meCompanySchema = z
  .object({
    id: z.uuid(),
    code: z.string().meta({ description: 'Upper case. Use it lower case in URLs.' }),
    displayName: z.string(),
    brandColor: z.string().nullable(),
    status: z
      .enum(COMPANY_STATUSES)
      .meta({ description: 'Archived only for a Group Super Admin.' }),
    roles: z.array(z.string()).meta({ description: 'The user’s company role codes there.' }),
    permissions: z.array(z.string()).meta({ description: 'Effective permissions there.' }),
  })
  .meta({ id: 'MeCompany', description: 'A company the user can open.' });

export const meResponseSchema = z
  .object({
    user: userSummarySchema,
    groupRoles: z.array(z.string()).meta({ description: 'Group role codes.' }),
    groupPermissions: z.array(z.string()).meta({ description: 'Permissions from group roles.' }),
    companies: z.array(meCompanySchema),
  })
  .meta({ id: 'MeResponse', description: 'The signed-in user, their roles and their companies.' });

export class MeResponseDto extends createZodDto(meResponseSchema) {}

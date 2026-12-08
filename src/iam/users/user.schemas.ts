import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema, localeSchema } from '../../common/schemas/common.schemas';
import { COMPANY_STATUSES, USER_STATUSES } from '../../db/schema';
import { assignableCompanyRoleCodeSchema, roleCodeSchema } from '../access/access.schemas';
import { userSessionSchema } from '../sessions/session.schemas';

export const userStatusSchema = z.enum(USER_STATUSES).meta({
  id: 'UserStatus',
  description: 'active, or disabled (cannot sign in; IAM-04).',
});

export const groupUserMfaStateSchema = z.enum(['enabled', 'required_missing', 'off']).meta({
  id: 'GroupUserMfaState',
  description:
    'Two-step verification (OPS-05): enabled ("Aktif"), required_missing (a role requires it and ' +
    'it is not set up: "Wajib, belum diatur"), or off ("Belum diatur").',
});

export const groupUserSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    status: userStatusSchema,
    lastLoginAt: instantSchema.nullable().meta({ description: 'Null if never signed in.' }),
    mfa: groupUserMfaStateSchema,
  })
  .meta({ id: 'GroupUser', description: 'A user in the group user list.' });

export const userListSchema = paginatedSchema(groupUserSchema, 'UserList');

export const listGroupUsersQuerySchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .max(100)
      .optional()
      .meta({ description: 'Matches the name or email.' }),
    status: userStatusSchema.optional(),
    mfa: groupUserMfaStateSchema.optional().meta({
      description: 'Only users in this 2FA state; required_missing lists the admins to chase.',
    }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListGroupUsersQuery' });

export const groupUserCompanySchema = z
  .object({
    company: z
      .object({
        id: z.uuid(),
        code: z.string(),
        displayName: z.string(),
        status: z.enum(COMPANY_STATUSES),
      })
      .meta({ id: 'GroupUserCompanyRef' }),
    roles: z.array(assignableCompanyRoleCodeSchema).meta({
      description: 'Company roles held there (the implicit employee role is not listed).',
    }),
    employment: z
      .object({
        id: z.uuid().meta({ description: 'The employee ID in that company.' }),
        employeeNo: z.string(),
        joinDate: z.iso.date(),
        endDate: z.iso.date().nullable().meta({ description: 'A pending last working day.' }),
        departmentName: z.string().nullable(),
        primaryPositionTitle: z.string().nullable(),
      })
      .nullable()
      .meta({ id: 'GroupUserEmployment', description: 'The active employment there, if any.' }),
  })
  .meta({ id: 'GroupUserCompany' });

export const groupUserDetailSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    phone: z.string().nullable(),
    avatarUrl: z.string().nullable().meta({ description: 'Presigned, valid for 5 minutes.' }),
    locale: localeSchema,
    status: userStatusSchema,
    lastLoginAt: instantSchema.nullable(),
    createdAt: instantSchema,
    groupRoles: z.array(roleCodeSchema),
    companies: z.array(groupUserCompanySchema).meta({
      description: 'Companies where the user holds a role or an active employment, by code.',
    }),
    sessions: z.array(userSessionSchema).meta({
      description: 'Active sessions, by last activity, newest first.',
    }),
    mfa: z
      .object({
        enabled: z.boolean(),
        required: z.boolean().meta({
          description: 'A role requires it (any group role, company_admin or hr_admin).',
        }),
        enabledAt: instantSchema.nullable(),
        viewerIsLastSuperAdmin: z.boolean().meta({
          description:
            'The viewer is the only active Group Super Admin: nobody can reset their 2FA in the ' +
            'app ("Kamu satu-satunya Super Admin grup. Simpan kode pemulihanmu baik-baik.").',
        }),
      })
      .meta({ id: 'GroupUserMfa', description: 'Two-step verification (OPS-05).' }),
  })
  .meta({
    id: 'GroupUserDetail',
    description: 'A user as the Group Super Admin sees it (IAM-04).',
  });

export const groupUserIdParamSchema = z.strictObject({ id: z.uuid() });

export class UserListDto extends createZodDto(userListSchema) {}
export class ListGroupUsersQueryDto extends createZodDto(listGroupUsersQuerySchema) {}
export class GroupUserDetailDto extends createZodDto(groupUserDetailSchema) {}
export class GroupUserIdParamDto extends createZodDto(groupUserIdParamSchema) {}

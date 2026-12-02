import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema } from '../../common/schemas/common.schemas';
import { USER_STATUSES } from '../../db/schema';
import {
  assignableCompanyRoleCodeSchema,
  permissionCodeSchema,
  roleCodeSchema,
} from '../access/access.schemas';
import { GROUP_ROLE_CODES } from '../access/permission-catalog';

export const userRefSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    status: z.enum(USER_STATUSES),
  })
  .meta({ id: 'UserRef', description: 'A user, as shown in lists.' });

export const groupRoleAssignmentSchema = z
  .object({
    id: z.uuid(),
    roleCode: z.enum(GROUP_ROLE_CODES),
    user: userRefSchema,
    createdAt: z.iso.datetime(),
    createdBy: z.uuid().nullable().meta({ description: 'Null when assigned by the CLI.' }),
  })
  .meta({ id: 'GroupRoleAssignment' });

export const groupRoleAssignmentListSchema = paginatedSchema(
  groupRoleAssignmentSchema,
  'GroupRoleAssignmentList',
);

export const listGroupRoleAssignmentsQuerySchema = z
  .strictObject({ roleCode: z.enum(GROUP_ROLE_CODES).optional(), ...paginationQueryShape })
  .meta({ id: 'ListGroupRoleAssignmentsQuery' });

export const createGroupRoleAssignmentSchema = z
  .strictObject({ userId: z.uuid(), roleCode: z.enum(GROUP_ROLE_CODES) })
  .meta({ id: 'CreateGroupRoleAssignmentRequest' });

export const idParamSchema = z.strictObject({ id: z.uuid() }).meta({ id: 'IdParam' });

export const companyRoleSchema = z
  .object({
    code: roleCodeSchema,
    permissions: z.array(permissionCodeSchema),
    assignable: z.boolean().meta({ description: 'False for the implicit employee role.' }),
  })
  .meta({ id: 'CompanyRole', description: 'A system company role and its permissions.' });

export const companyRoleListSchema = z
  .object({ data: z.array(companyRoleSchema) })
  .meta({ id: 'CompanyRoleList' });

export const companyRoleAssignmentSchema = z
  .object({
    id: z.uuid(),
    roleCode: assignableCompanyRoleCodeSchema,
    user: userRefSchema,
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
  })
  .meta({ id: 'CompanyRoleAssignment' });

export const companyMemberRolesSchema = z
  .object({
    user: userRefSchema,
    roles: z.array(
      z
        .object({
          id: z.uuid(),
          roleCode: assignableCompanyRoleCodeSchema,
          createdAt: instantSchema,
        })
        .meta({ id: 'HeldCompanyRole', description: 'One assignment; `id` is the assignment ID.' }),
    ),
  })
  .meta({ id: 'CompanyMemberRoles', description: 'A person and their company roles.' });

export const companyRoleAssignmentListSchema = paginatedSchema(
  companyMemberRolesSchema,
  'CompanyRoleAssignmentList',
);

export const listCompanyRoleAssignmentsQuerySchema = z
  .strictObject({ roleCode: assignableCompanyRoleCodeSchema.optional(), ...paginationQueryShape })
  .meta({ id: 'ListCompanyRoleAssignmentsQuery' });

export const createCompanyRoleAssignmentSchema = z
  .strictObject({ userId: z.uuid(), roleCode: assignableCompanyRoleCodeSchema })
  .meta({ id: 'CreateCompanyRoleAssignmentRequest' });

export class CompanyRoleListDto extends createZodDto(companyRoleListSchema) {}
export class CompanyRoleAssignmentDto extends createZodDto(companyRoleAssignmentSchema) {}
export class CompanyRoleAssignmentListDto extends createZodDto(companyRoleAssignmentListSchema) {}
export class ListCompanyRoleAssignmentsQueryDto extends createZodDto(
  listCompanyRoleAssignmentsQuerySchema,
) {}
export class CreateCompanyRoleAssignmentDto extends createZodDto(
  createCompanyRoleAssignmentSchema,
) {}

export class GroupRoleAssignmentDto extends createZodDto(groupRoleAssignmentSchema) {}
export class GroupRoleAssignmentListDto extends createZodDto(groupRoleAssignmentListSchema) {}
export class ListGroupRoleAssignmentsQueryDto extends createZodDto(
  listGroupRoleAssignmentsQuerySchema,
) {}
export class CreateGroupRoleAssignmentDto extends createZodDto(createGroupRoleAssignmentSchema) {}
export class IdParamDto extends createZodDto(idParamSchema) {}

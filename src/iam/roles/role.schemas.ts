import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { USER_STATUSES } from '../../db/schema';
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

export class GroupRoleAssignmentDto extends createZodDto(groupRoleAssignmentSchema) {}
export class GroupRoleAssignmentListDto extends createZodDto(groupRoleAssignmentListSchema) {}
export class ListGroupRoleAssignmentsQueryDto extends createZodDto(
  listGroupRoleAssignmentsQuerySchema,
) {}
export class CreateGroupRoleAssignmentDto extends createZodDto(createGroupRoleAssignmentSchema) {}
export class IdParamDto extends createZodDto(idParamSchema) {}

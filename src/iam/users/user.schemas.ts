import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { userRefSchema } from '../roles/role.schemas';

export const userListSchema = paginatedSchema(userRefSchema, 'UserList');

export const listGroupUsersQuerySchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .max(100)
      .optional()
      .meta({ description: 'Matches the name or email.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListGroupUsersQuery' });

export class UserListDto extends createZodDto(userListSchema) {}
export class ListGroupUsersQueryDto extends createZodDto(listGroupUsersQuerySchema) {}

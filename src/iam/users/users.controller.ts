import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../access/require-permission.decorator';
import { ListGroupUsersQueryDto, UserListDto } from './user.schemas';
import { UsersService } from './users.service';

@ApiTags('group')
@Controller({ path: 'group/users', version: '1' })
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @RequirePermission('iam.user.read')
  @ApiOperation({
    summary: 'Search users across the group',
    description: 'By name or email, ordered by name. Used to pick a Company Admin.',
  })
  @ZodResponse({ status: 200, type: UserListDto, description: 'One page.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs iam.user.read.' })
  listGroupUsers(@Query() query: ListGroupUsersQueryDto) {
    return this.users.search(query);
  }
}

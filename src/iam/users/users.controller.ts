import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../access/require-permission.decorator';
import { RevokedSessionsDto } from '../sessions/session.schemas';
import { GroupUsersService } from './group-users.service';
import {
  GroupUserDetailDto,
  GroupUserIdParamDto,
  ListGroupUsersQueryDto,
  UserListDto,
} from './user.schemas';
import { UserAccountsService } from './user-accounts.service';
import { UsersService } from './users.service';

const MANAGE = 'FORBIDDEN: needs iam.user.manage (a group permission).';
const NOT_FOUND = 'NOT_FOUND: no such user.';

@ApiTags('group')
@Controller({ path: 'group/users', version: '1' })
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly groupUsers: GroupUsersService,
    private readonly accounts: UserAccountsService,
  ) {}

  @Get()
  @RequirePermission('iam.user.read')
  @ApiOperation({
    summary: 'Search users across the group',
    description:
      'By name or email, ordered by name, with the account status and last login. Used to pick ' +
      'a Company Admin and to manage accounts.',
  })
  @ZodResponse({ status: 200, type: UserListDto, description: 'One page.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs iam.user.read.' })
  async listGroupUsers(@Query() query: ListGroupUsersQueryDto) {
    const page = await this.users.search(query);
    return {
      data: page.data.map((row) => ({
        ...row,
        lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }

  @Get(':id')
  @RequirePermission('iam.user.read')
  @ApiOperation({
    summary: 'Get a user',
    description: 'Status, last login, companies with roles and employment, and active sessions.',
  })
  @ZodResponse({ status: 200, type: GroupUserDetailDto, description: 'The user.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs iam.user.read.', 404: NOT_FOUND })
  getGroupUser(@Param() params: GroupUserIdParamDto) {
    return this.groupUsers.detail(params.id);
  }

  @Post(':id/sessions/revoke')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  @ApiOperation({
    summary: 'Sign a user out everywhere',
    description: 'Revokes every session of the user. Audited with the count.',
  })
  @ZodResponse({ status: 200, type: RevokedSessionsDto, description: 'The count.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND })
  async revokeGroupUserSessions(@Param() params: GroupUserIdParamDto) {
    return { revoked: await this.accounts.revokeSessions(params.id) };
  }

  @Post(':id/disable')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  @ApiOperation({
    summary: 'Disable an account',
    description:
      'The person can no longer sign in (ACCOUNT_DISABLED): every session and unused reset or ' +
      'activation link is revoked. Employments, roles and history stay. Disabling a disabled ' +
      'account changes nothing.',
  })
  @ZodResponse({ status: 200, type: GroupUserDetailDto, description: 'The user.' })
  @ApiProblems({
    403: MANAGE,
    404: NOT_FOUND,
    422:
      'CANNOT_DISABLE_SELF: your own account. LAST_SUPER_ADMIN: the last active Group Super ' +
      'Admin.',
  })
  async disableGroupUser(@Param() params: GroupUserIdParamDto) {
    await this.accounts.disable(params.id);
    return this.groupUsers.detail(params.id);
  }

  @Post(':id/enable')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  @ApiOperation({
    summary: 'Enable an account',
    description: 'The person can sign in again. Old sessions stay signed out.',
  })
  @ZodResponse({ status: 200, type: GroupUserDetailDto, description: 'The user.' })
  @ApiProblems({ 403: MANAGE, 404: NOT_FOUND })
  async enableGroupUser(@Param() params: GroupUserIdParamDto) {
    await this.accounts.enable(params.id);
    return this.groupUsers.detail(params.id);
  }
}

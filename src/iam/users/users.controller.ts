import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { notFoundProblem } from '../../common/problem/problems';
import { RequirePermission } from '../access/require-permission.decorator';
import { unauthenticated } from '../auth/auth.guard';
import { MfaResetDto } from '../mfa/mfa.schemas';
import { MfaEnrollmentService } from '../mfa/mfa-enrollment.service';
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
    private readonly mfa: MfaEnrollmentService,
  ) {}

  @Get()
  @RequirePermission('iam.user.read')
  @ApiOperation({
    summary: 'Search users across the group',
    description:
      'By name or email, ordered by name, with the account status, last login and 2FA state ' +
      '(OPS-05; `mfa=required_missing` lists the admins who still have to set it up). Used to pick ' +
      'a Company Admin and to manage accounts.',
  })
  @ZodResponse({ status: 200, type: UserListDto, description: 'One page.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs iam.user.read.' })
  listGroupUsers(@Query() query: ListGroupUsersQueryDto) {
    return this.groupUsers.list(query);
  }

  @Get(':id')
  @RequirePermission('iam.user.read')
  @ApiOperation({
    summary: 'Get a user',
    description:
      'Status, last login, companies with roles and employment, active sessions, and the 2FA ' +
      'state (OPS-05).',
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

  @Post(':id/mfa/reset')
  @HttpCode(204)
  @RequirePermission('iam.user_mfa.reset')
  @ApiOperation({
    summary: "Reset a user's two-step verification",
    description:
      'For a user who lost their phone and their recovery codes (OPS-05): deletes their secret ' +
      'and recovery codes, signs them out everywhere, audits the reason and notifies them. A user ' +
      'whose role requires 2FA sets it up again at the next sign-in. Never for your own account.',
  })
  @ApiNoContentResponse({ description: 'Reset.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.user_mfa.reset (a group permission).',
    404: NOT_FOUND,
    409: 'MFA_NOT_ENABLED: the user has no active 2FA.',
    422: 'CANNOT_RESET_OWN_MFA: your own account. VALIDATION_FAILED (reason: 5 to 500 characters).',
  })
  async resetGroupUserMfa(
    @Param() params: GroupUserIdParamDto,
    @Body() body: MfaResetDto,
  ): Promise<void> {
    const actorId = currentUserId();
    if (actorId === null) {
      throw unauthenticated();
    }
    if ((await this.users.findById(params.id)) === undefined) {
      throw notFoundProblem('No such user.');
    }
    await this.mfa.reset(params.id, body.reason, { type: 'user', userId: actorId });
  }
}

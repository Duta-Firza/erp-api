import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { RequirePermission } from '../access/require-permission.decorator';
import { setSessionCookie } from '../sessions/session-cookie';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import {
  ActivationCheckRequestDto,
  ActivationCheckResponseDto,
  ActivationRequestDto,
  ActivationResponseDto,
  InvitationDto,
  InvitationIdParamDto,
  InvitationListDto,
  ListInvitationsQueryDto,
  SendInvitationsRequestDto,
  SendInvitationsResponseDto,
} from './invitation.schemas';
import { InvitationsService, type InvitationView } from './invitations.service';

const MANAGE =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN ' +
  '(needs iam.invitation.manage).';

function toInvitation(view: InvitationView) {
  const { row } = view;
  return {
    id: row.id,
    userId: row.userId,
    email: row.email,
    fullName: view.fullName,
    status: view.status,
    sentAt: row.sentAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    invitedBy: row.invitedBy,
  };
}

/** The active company's invitations (IAM-03). */
@ApiTags('invitations')
@TenantScoped()
@Controller({ path: 'invitations', version: '1' })
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Post()
  @HttpCode(200)
  @RequirePermission('iam.invitation.manage')
  @ApiOperation({
    summary: 'Invite people',
    description:
      'One invitation per user. Without a password: a 7-day activation link (sent). With one: ' +
      'an email saying they were added (notified). Others are skipped with a reason.',
  })
  @ZodResponse({ status: 200, type: SendInvitationsResponseDto, description: 'The counts.' })
  @ApiProblems({ 403: MANAGE, 422: 'VALIDATION_FAILED.', 503: 'SERVICE_UNAVAILABLE.' })
  async sendInvitations(@Body() body: SendInvitationsRequestDto) {
    return this.invitations.send(activeCompanyId(), body.userIds);
  }

  @Get()
  @RequirePermission('iam.invitation.manage')
  @ApiOperation({ summary: 'List invitations', description: 'Newest first.' })
  @ZodResponse({ status: 200, type: InvitationListDto, description: 'One page.' })
  @ApiProblems({ 403: MANAGE, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listInvitations(@Query() query: ListInvitationsQueryDto) {
    const page = await this.invitations.list(activeCompanyId(), query);
    return { data: page.data.map(toInvitation), nextCursor: page.nextCursor };
  }

  @Post(':id/resend')
  @HttpCode(200)
  @RequirePermission('iam.invitation.manage')
  @ApiOperation({
    summary: 'Resend an invitation',
    description:
      'A new 7-day link for a pending or expired invitation; the old link stops working.',
  })
  @ZodResponse({ status: 200, type: InvitationDto, description: 'The invitation.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such invitation in this company.',
    409:
      'INVITATION_NOT_PENDING, ACCOUNT_ALREADY_ACTIVE, USER_DISABLED, or ALREADY_INVITED (a ' +
      'newer invitation is pending).',
    422: 'USER_NOT_MEMBER.',
    429: 'RATE_LIMITED: 5 invitations per person per day (Retry-After).',
    503: 'SERVICE_UNAVAILABLE.',
  })
  async resendInvitation(@Param() params: InvitationIdParamDto) {
    return toInvitation(await this.invitations.resend(activeCompanyId(), params.id));
  }

  @Post(':id/revoke')
  @HttpCode(200)
  @RequirePermission('iam.invitation.manage')
  @ApiOperation({ summary: 'Revoke an invitation', description: 'Its link stops working.' })
  @ZodResponse({ status: 200, type: InvitationDto, description: 'The invitation.' })
  @ApiProblems({
    403: MANAGE,
    404: 'NOT_FOUND: no such invitation in this company.',
    409: 'INVITATION_NOT_PENDING.',
  })
  async revokeInvitation(@Param() params: InvitationIdParamDto) {
    return toInvitation(await this.invitations.revoke(activeCompanyId(), params.id));
  }
}

/** Public account activation by invitation token (IAM-03). */
@ApiTags('auth')
@Controller({ path: 'auth/activation', version: '1' })
export class ActivationController {
  constructor(
    private readonly invitations: InvitationsService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  @Public()
  @Post('check')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Check an activation token',
    description:
      'For the activation page: only the email and the company name. The token goes in the ' +
      'body, never in a URL. Requires the app `Origin`.',
  })
  @ZodResponse({ status: 200, type: ActivationCheckResponseDto, description: 'The token works.' })
  @ApiProblems({
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422: 'TOKEN_INVALID: unknown, expired, used or revoked (ask HR for a new invitation).',
  })
  async checkActivation(@Body() body: ActivationCheckRequestDto) {
    return this.invitations.check(body.token);
  }

  @Public()
  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Activate an account',
    description:
      'Sets the password, accepts the invitation and signs in (the `erp_session` cookie), so the ' +
      'web app can open the company. Requires the app `Origin`.',
  })
  @ZodResponse({
    status: 200,
    type: ActivationResponseDto,
    description: 'Activated and signed in.',
  })
  @ApiProblems({
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422: 'TOKEN_INVALID. PASSWORD_POLICY_VIOLATED (password). VALIDATION_FAILED.',
  })
  async activateAccount(
    @Body() body: ActivationRequestDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { user, company, sessionToken } = await this.invitations.activate(
      body.token,
      body.password,
    );
    setSessionCookie(reply, sessionToken, this.sessions.cookieMaxAgeSeconds, this.env);
    return {
      user: await this.users.summary(user),
      company: { id: company.id, code: company.code },
    };
  }
}

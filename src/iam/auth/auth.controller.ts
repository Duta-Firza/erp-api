import { Body, Controller, HttpCode, Inject, Post, Res } from '@nestjs/common';
import { ApiAcceptedResponse, ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { PasswordResetRequests } from '../accounts/password-reset-requests';
import { PasswordsService } from '../accounts/passwords.service';
import { clearSessionCookie, setSessionCookie } from '../sessions/session-cookie';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import { unauthenticated } from './auth.guard';
import {
  LoginRequestDto,
  LoginResponseDto,
  PasswordResetConfirmDto,
  PasswordResetRequestDto,
} from './auth.schemas';
import { AuthService } from './auth.service';

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    private readonly resetRequests: PasswordResetRequests,
    private readonly passwords: PasswordsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in',
    description:
      'Checks the email and password and starts a new session in the `erp_session` cookie ' +
      '(HttpOnly, Secure, SameSite=Lax, Path=/). Requires the app `Origin`.',
  })
  @ZodResponse({ status: 200, type: LoginResponseDto, description: 'Signed in.' })
  @ApiProblems({
    401: 'INVALID_CREDENTIALS: the email or password is wrong (the same answer for unknown emails).',
    403: 'ACCOUNT_DISABLED: the account is disabled. ORIGIN_NOT_ALLOWED: wrong Origin.',
    429: 'TOO_MANY_ATTEMPTS: too many failures for this email or IP. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: sign-in is unavailable (the rate limiter cannot be reached).',
  })
  async login(@Body() body: LoginRequestDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const { user, token } = await this.auth.login(body);
    setSessionCookie(reply, token, this.sessions.cookieMaxAgeSeconds, this.env);
    return { user: await this.users.summary(user) };
  }

  @Post('logout')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Sign out',
    description: 'Revokes the current session and clears the cookie.',
  })
  @ApiNoContentResponse({ description: 'Signed out. The cookie is cleared.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
  })
  async logout(@Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
    const actor = currentRequestContext()?.actor;
    if (actor?.type !== 'user' || actor.sessionId === null) {
      throw unauthenticated();
    }
    await this.auth.logout(actor.sessionId, actor.userId);
    clearSessionCookie(reply, this.env);
  }

  @Public()
  @Post('password-reset/request')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Request a password reset email',
    description:
      'Always answers 202, in the same time, whether or not the email has an account. An active ' +
      'account (also one that was never activated) gets a link to ' +
      '`<APP_ORIGIN>/reset-password#token=…`, valid for 30 minutes. At most 3 requests per email ' +
      'and 20 per IP per hour are sent; more still answer 202. Requires the app `Origin`.',
  })
  @ApiAcceptedResponse({ description: 'Accepted. No body.' })
  @ApiProblems({
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422: 'VALIDATION_FAILED: not an email address.',
    503: 'SERVICE_UNAVAILABLE: requests cannot be accepted right now (Redis unavailable).',
  })
  async requestPasswordReset(@Body() body: PasswordResetRequestDto): Promise<void> {
    await this.resetRequests.request(body.email);
  }

  @Public()
  @Post('password-reset/confirm')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Set a new password with a reset token',
    description:
      'Sets the password, uses the token and signs the user out everywhere (every session is ' +
      'revoked and the cookie is cleared); the user then signs in again. Requires the app `Origin`.',
  })
  @ApiNoContentResponse({ description: 'Password set. Sign in again.' })
  @ApiProblems({
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422:
      'TOKEN_INVALID: unknown, expired, used or revoked token. PASSWORD_POLICY_VIOLATED ' +
      '(newPassword). VALIDATION_FAILED.',
  })
  async confirmPasswordReset(
    @Body() body: PasswordResetConfirmDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    await this.passwords.confirmReset(body.token, body.newPassword);
    clearSessionCookie(reply, this.env);
  }
}

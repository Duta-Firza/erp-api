import { Body, Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodResponse, ZodValidationPipe } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { PasswordResetRequests } from '../accounts/password-reset-requests';
import { PasswordsService } from '../accounts/passwords.service';
import { MFA_CHALLENGE_COOKIE } from '../mfa/mfa-challenges';
import { clearMfaChallengeCookie, setMfaChallengeCookie } from '../mfa/mfa-cookie';
import { MfaSetupAllowed } from '../mfa/mfa-setup-allowed.decorator';
import { clearSessionCookie, setSessionCookie } from '../sessions/session-cookie';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import { unauthenticated } from './auth.guard';
import {
  LoginRequestDto,
  LoginResponseDto,
  type MfaVerifyRequest,
  MfaVerifyRequestDto,
  MfaVerifyResponseDto,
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
      'Checks the email and password. Without 2FA it starts a new session in the `erp_session` ' +
      'cookie (HttpOnly, Secure, SameSite=Lax, Path=/) and answers `status: signed_in`. With 2FA ' +
      '(OPS-05) it starts no session yet: it answers `status: mfa_required` and sets the 5-minute ' +
      'challenge cookie `erp_mfa` (HttpOnly, Secure, SameSite=Strict, Path=/api/v1/auth/mfa); ' +
      'send the code to `POST /auth/mfa/verify`. A new password attempt replaces the challenge. ' +
      'Requires the app `Origin`.',
  })
  @ZodResponse({
    status: 200,
    type: LoginResponseDto,
    description: 'Signed in, or a second factor is needed.',
  })
  @ApiProblems({
    401: 'INVALID_CREDENTIALS: the email or password is wrong (the same answer for unknown emails).',
    403: 'ACCOUNT_DISABLED: the account is disabled. ORIGIN_NOT_ALLOWED: wrong Origin.',
    429: 'TOO_MANY_ATTEMPTS: too many failures for this email or IP. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: sign-in is unavailable (Redis cannot be reached).',
  })
  async login(@Body() body: LoginRequestDto, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.auth.login(body);
    if (result.status === 'mfa_required') {
      setMfaChallengeCookie(reply, result.challengeToken, this.env);
      return {
        status: result.status,
        methods: result.methods,
        expiresAt: result.expiresAt.toISOString(),
      };
    }
    setSessionCookie(reply, result.token, this.sessions.cookieMaxAgeSeconds, this.env);
    return { status: result.status, user: await this.users.summary(result.user) };
  }

  @Public()
  @Post('mfa/verify')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Sign in with a second factor',
    description:
      'The second step of a sign-in with 2FA (OPS-05). Needs the `erp_mfa` challenge cookie of ' +
      '`POST /auth/login` and the app `Origin`, and takes the current 6-digit code or an unused ' +
      'recovery code. On success it starts the session (`erp_session`) and clears the challenge. ' +
      'Wrong codes: 5 end the challenge; 5 for one user within 15 minutes lock the second factor ' +
      'for 15 minutes and notify the user; each counts toward the login limit per IP.',
  })
  @ApiBody({ type: MfaVerifyRequestDto })
  @ZodResponse({ status: 200, type: MfaVerifyResponseDto, description: 'Signed in.' })
  @ApiProblems({
    401:
      'MFA_CHALLENGE_INVALID: no, an expired or a used-up challenge (back to the password). ' +
      'MFA_CODE_INVALID: a wrong code or recovery code, with `attemptsLeft`.',
    403: 'ACCOUNT_DISABLED: the account is disabled. ORIGIN_NOT_ALLOWED: wrong Origin.',
    422: 'VALIDATION_FAILED: send `code` (6 digits) or `recoveryCode`, not both.',
    429: 'TOO_MANY_ATTEMPTS: the second factor is locked, or this IP is blocked. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: the second factor is unavailable (Redis cannot be reached).',
  })
  async verifyMfa(
    @Body(new ZodValidationPipe(MfaVerifyRequestDto)) body: MfaVerifyRequest,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    try {
      const { user, token, recoveryCodesRemaining } = await this.auth.verifySecondFactor(
        request.cookies[MFA_CHALLENGE_COOKIE],
        body,
      );
      clearMfaChallengeCookie(reply, this.env);
      setSessionCookie(reply, token, this.sessions.cookieMaxAgeSeconds, this.env);
      return {
        status: 'signed_in' as const,
        user: await this.users.summary(user),
        recoveryCodesRemaining,
      };
    } catch (error) {
      if (
        error instanceof ProblemException &&
        (error.problem.code === 'MFA_CHALLENGE_INVALID' ||
          error.problem.code === 'ACCOUNT_DISABLED' ||
          error.problem.status === 429)
      ) {
        clearMfaChallengeCookie(reply, this.env);
      }
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(204)
  @MfaSetupAllowed()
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

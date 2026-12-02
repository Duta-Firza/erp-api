import { Body, Controller, HttpCode, Inject, Post, Res } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { Public } from '../../common/auth/public.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { clearSessionCookie, setSessionCookie } from '../sessions/session-cookie';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import { unauthenticated } from './auth.guard';
import { LoginRequestDto, LoginResponseDto } from './auth.schemas';
import { AuthService } from './auth.service';

@ApiTags('auth')
@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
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
    return { user: this.users.toSummary(user) };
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
}

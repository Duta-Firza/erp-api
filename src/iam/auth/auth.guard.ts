import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { IS_PUBLIC } from '../../common/auth/public.decorator';
import { requestContextOf } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { clearSessionCookie } from '../sessions/session-cookie';
import { SESSION_COOKIE } from '../sessions/session-token';
import { SessionsService } from '../sessions/sessions.service';

export function unauthenticated(): ProblemException {
  return new ProblemException({
    status: 401,
    code: 'UNAUTHENTICATED',
    detail: 'You need to sign in to access this resource.',
  });
}

/**
 * Global guard: every endpoint needs a valid session unless it is `@Public()` (IAM-01). On success
 * the request context's actor becomes the signed-in user. An invalid cookie is cleared.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionsService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const token = request.cookies[SESSION_COOKIE];
    if (token === undefined || token.length === 0) {
      throw unauthenticated();
    }
    const session = await this.sessions.authenticate(token);
    if (session === null) {
      clearSessionCookie(http.getResponse<FastifyReply>(), this.env);
      throw unauthenticated();
    }
    requestContextOf(request).actor = {
      type: 'user',
      userId: session.userId,
      sessionId: session.sessionId,
    };
    return true;
  }
}

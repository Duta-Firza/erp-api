import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ProblemException } from '../../common/problem/problem.exception';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { isOriginAllowed } from './origin';

/**
 * First global guard: refuses state-changing requests from another origin (CSRF, IAM-01) with
 * `403 ORIGIN_NOT_ALLOWED`. It applies to public endpoints too, login included.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (!isOriginAllowed(request.method, request.headers, this.env.APP_ORIGIN)) {
      throw new ProblemException({
        status: 403,
        code: 'ORIGIN_NOT_ALLOWED',
        detail: 'Requests that change data must come from the app.',
      });
    }
    return true;
  }
}

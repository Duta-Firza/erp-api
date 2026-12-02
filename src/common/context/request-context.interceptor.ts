import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { from, lastValueFrom, Observable } from 'rxjs';
import { DbContext } from '../../db/db-context';
import { requestContextOf, runWithContext } from './request-context';

/**
 * Runs every HTTP handler inside its request context, so services can read the actor, request ID,
 * IP and user agent with `currentRequestContext()`. On `@TenantScoped()` routes (the tenant guard set
 * `tenant`), the whole handler runs inside one transaction in that company's tenant context
 * (ORG-03, ADR 0009): every query it makes is isolated by RLS.
 *
 * Guards run before interceptors, so they call `runWithContext(requestContextOf(request), ...)`
 * themselves when they need it.
 */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  constructor(private readonly db: DbContext) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const requestContext = requestContextOf(context.switchToHttp().getRequest<FastifyRequest>());
    const tenant = requestContext.tenant;
    if (tenant !== null) {
      return from(
        runWithContext(requestContext, () =>
          this.db.withTenant(tenant.companyId, () =>
            lastValueFrom(next.handle(), { defaultValue: undefined }),
          ),
        ),
      );
    }
    return new Observable((subscriber) =>
      runWithContext(requestContext, () => next.handle().subscribe(subscriber)),
    );
  }
}

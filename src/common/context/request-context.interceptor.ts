import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Observable } from 'rxjs';
import { requestContextOf, runWithContext } from './request-context';

/**
 * Runs every HTTP handler inside its request context, so services can read the actor, request ID,
 * IP and user agent with `currentRequestContext()`. Guards run before interceptors, so they call
 * `runWithContext(requestContextOf(request), ...)` themselves when they need it.
 */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const requestContext = requestContextOf(context.switchToHttp().getRequest<FastifyRequest>());
    return new Observable((subscriber) =>
      runWithContext(requestContext, () => next.handle().subscribe(subscriber)),
    );
  }
}

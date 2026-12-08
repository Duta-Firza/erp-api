import { type ArgumentsHost, Catch, type ExceptionFilter, Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { reportServerError } from '../../monitoring/sentry';
import { requestContextOf } from '../context/request-context';
import { ProblemException } from './problem.exception';
import { toProblem } from './problem.mapper';
import { PROBLEM_CONTENT_TYPE } from './problem.schema';

/**
 * The one global exception filter. Every error leaves the API as `application/problem+json`, including
 * unknown routes and errors Fastify raises before routing (malformed JSON, unsupported media types),
 * which Nest also passes to global filters. Unexpected server errors are logged with their stack,
 * reported to Sentry when it is configured (OPS-04: the route pattern, request ID, company and user
 * ID, never the request itself), and returned without any internals.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ProblemDetails');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    const problem = toProblem(exception, {
      instance: request.url.split('?', 1)[0] ?? '/',
      requestId: String(request.id),
    });

    // A ProblemException is an expected outcome (for example readiness 503), not a bug.
    if (problem.status >= 500 && !(exception instanceof ProblemException)) {
      if (exception instanceof Error) {
        this.logger.error(exception);
      } else {
        this.logger.error({ exception }, 'Non-error value thrown while handling a request');
      }
      const context = requestContextOf(request);
      reportServerError(exception, {
        requestId: String(request.id),
        method: request.method,
        route: request.routeOptions.url ?? null,
        companyId: context.tenant?.companyId ?? null,
        userId: context.actor.type === 'user' ? context.actor.userId : null,
      });
    }

    if (reply.sent) {
      return;
    }
    if (exception instanceof ProblemException && exception.problem.headers) {
      void reply.headers(exception.problem.headers);
    }
    void reply
      .status(problem.status)
      .header('content-type', PROBLEM_CONTENT_TYPE)
      .send(JSON.stringify(problem));
  }
}

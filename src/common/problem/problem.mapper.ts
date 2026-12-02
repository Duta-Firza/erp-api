import { STATUS_CODES } from 'node:http';
import { HttpException } from '@nestjs/common';
import { ZodValidationException } from 'nestjs-zod';
import { ZodError } from 'zod';
import { ProblemException } from './problem.exception';
import type { ProblemBody, ProblemFieldError } from './problem.schema';

export interface ProblemContext {
  /** Request path without the query string. */
  readonly instance: string;
  readonly requestId: string;
}

interface StatusProblem {
  readonly code: string;
  readonly title: string;
  readonly detail: string;
}

const STATUS_PROBLEMS: Readonly<Record<number, StatusProblem>> = {
  400: { code: 'BAD_REQUEST', title: 'Bad request', detail: 'The request is malformed.' },
  401: {
    code: 'UNAUTHENTICATED',
    title: 'Authentication required',
    detail: 'You need to sign in to access this resource.',
  },
  403: {
    code: 'FORBIDDEN',
    title: 'Forbidden',
    detail: 'You are not allowed to perform this action.',
  },
  404: {
    code: 'NOT_FOUND',
    title: 'Not found',
    detail: 'The requested resource was not found.',
  },
  405: {
    code: 'METHOD_NOT_ALLOWED',
    title: 'Method not allowed',
    detail: 'The request method is not supported for this resource.',
  },
  406: {
    code: 'NOT_ACCEPTABLE',
    title: 'Not acceptable',
    detail: 'The requested representation is not available.',
  },
  409: {
    code: 'CONFLICT',
    title: 'Conflict',
    detail: 'The request conflicts with the current state of the resource.',
  },
  413: {
    code: 'PAYLOAD_TOO_LARGE',
    title: 'Payload too large',
    detail: 'The request body is too large.',
  },
  415: {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    title: 'Unsupported media type',
    detail: 'The request content type is not supported.',
  },
  422: {
    code: 'VALIDATION_FAILED',
    title: 'Validation failed',
    detail: 'One or more fields are invalid.',
  },
  429: {
    code: 'RATE_LIMITED',
    title: 'Too many requests',
    detail: 'Too many requests. Try again later.',
  },
  500: {
    code: 'INTERNAL_ERROR',
    title: 'Internal server error',
    detail: 'An unexpected error occurred.',
  },
  503: {
    code: 'SERVICE_UNAVAILABLE',
    title: 'Service unavailable',
    detail: 'The service is temporarily unavailable.',
  },
};

const INTERNAL_ERROR = 500;

/** Problem type URI derived from the code: `VALIDATION_FAILED` → `/problems/validation-failed`. */
export function problemTypeFor(code: string): string {
  return `/problems/${code.toLowerCase().replaceAll('_', '-')}`;
}

export function statusProblem(status: number): StatusProblem {
  const known = STATUS_PROBLEMS[status];
  if (known) {
    return known;
  }
  const title = STATUS_CODES[status] ?? 'Error';
  return { code: `HTTP_${status}`, title, detail: `${title}.` };
}

/**
 * Maps anything thrown while handling a request to a problem body. Only 4xx problems carry details
 * from the exception. A 5xx problem never contains the error message, stack or other internals:
 * the caller logs the exception instead.
 */
export function toProblem(exception: unknown, context: ProblemContext): ProblemBody {
  if (exception instanceof ProblemException) {
    const { status, code, title, detail, errors, extensions } = exception.problem;
    return {
      ...extensions,
      ...base(status, code, title ?? statusProblem(status).title, detail, context),
      ...(errors ? { errors: [...errors] } : {}),
    };
  }

  if (exception instanceof ZodValidationException) {
    const zodError = exception.getZodError();
    const preset = statusProblem(422);
    return {
      ...base(422, preset.code, preset.title, preset.detail, context),
      errors: zodError instanceof ZodError ? toFieldErrors(zodError) : [],
    };
  }

  if (exception instanceof HttpException) {
    return fromStatus(exception.getStatus(), httpExceptionDetail(exception), context);
  }

  const frameworkError = asClientError(exception);
  if (frameworkError) {
    return fromStatus(frameworkError.statusCode, frameworkError.message, context);
  }

  return fromStatus(INTERNAL_ERROR, undefined, context);
}

/** Converts zod issues to `errors[]`. Each unknown key becomes its own entry with its own path. */
export function toFieldErrors(error: ZodError): ProblemFieldError[] {
  return error.issues.flatMap((issue): ProblemFieldError[] => {
    const path = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        path: [...path, key].join('.'),
        code: issue.code,
        message: `Unrecognized field: ${key}`,
      }));
    }
    return [{ path: path.join('.'), code: issue.code, message: issue.message }];
  });
}

function fromStatus(status: number, detail: string | undefined, context: ProblemContext) {
  const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
  const preset = statusProblem(safeStatus);
  const exposeDetail = safeStatus < 500 && detail !== undefined && detail.length > 0;
  return base(
    safeStatus,
    preset.code,
    preset.title,
    exposeDetail ? detail : preset.detail,
    context,
  );
}

function base(
  status: number,
  code: string,
  title: string,
  detail: string,
  context: ProblemContext,
) {
  return {
    type: problemTypeFor(code),
    title,
    status,
    code,
    detail,
    instance: context.instance,
    requestId: context.requestId,
  };
}

/** Nest's handler for unknown routes says "Cannot GET /path?query". Drop the query string. */
const ROUTE_NOT_FOUND = /^Cannot ([A-Z]+) ([^?\s]*)\S*$/;

/**
 * Returns the message only when the code that threw the exception supplied one. A bare
 * `new NotFoundException()` gets the standard detail instead of Nest's "Not Found".
 */
function httpExceptionDetail(exception: HttpException): string | undefined {
  const response = exception.getResponse();
  let message: string | undefined;
  if (typeof response === 'string') {
    message = response;
  } else if (
    typeof response === 'object' &&
    response !== null &&
    'error' in response &&
    'message' in response &&
    typeof response.message === 'string'
  ) {
    message = response.message;
  }
  const routeNotFound = message === undefined ? null : ROUTE_NOT_FOUND.exec(message);
  return routeNotFound ? `No route matches ${routeNotFound[1]} ${routeNotFound[2]}.` : message;
}

/** Fastify raises errors such as invalid JSON bodies with a 4xx `statusCode` before Nest runs. */
function asClientError(exception: unknown): { statusCode: number; message: string } | undefined {
  if (
    exception instanceof Error &&
    'statusCode' in exception &&
    typeof exception.statusCode === 'number' &&
    exception.statusCode >= 400 &&
    exception.statusCode < 500
  ) {
    return { statusCode: exception.statusCode, message: exception.message };
  }
  return undefined;
}

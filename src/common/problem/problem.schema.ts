import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** Stable, machine-readable error code. The web app maps codes to i18n messages. */
export const PROBLEM_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

export const problemFieldErrorSchema = z
  .object({
    path: z.string().meta({
      description:
        'Dot-separated path of the invalid field. Empty when the whole input is invalid.',
      example: 'startDate',
    }),
    code: z.string().meta({ description: 'Validation issue code.', example: 'too_small' }),
    message: z.string().meta({ example: 'Too small: expected string to have >=1 characters' }),
  })
  .meta({ id: 'ProblemFieldError', description: 'One invalid field of a validation problem.' });

/**
 * RFC 9457 problem details (`application/problem+json`), the body of every error response.
 * See the superproject's docs/01-architecture/api-conventions.md.
 */
export const problemSchema = z
  .object({
    type: z.string().meta({
      description: 'URI reference that identifies the problem type.',
      example: '/problems/validation-failed',
    }),
    title: z.string().meta({ description: 'Short, human-readable summary of the problem type.' }),
    status: z.int().min(400).max(599).meta({ description: 'HTTP status code.' }),
    code: z.string().regex(PROBLEM_CODE_PATTERN).meta({
      description: 'Stable, machine-readable UPPER_SNAKE_CASE error code.',
      example: 'VALIDATION_FAILED',
    }),
    detail: z.string().meta({ description: 'Human-readable explanation of this occurrence.' }),
    instance: z.string().meta({
      description: 'Path of the request that caused the problem.',
      example: '/api/v1/leave-requests',
    }),
    requestId: z.string().meta({
      description: 'Correlation ID, also sent in the X-Request-Id response header.',
    }),
    errors: z
      .array(problemFieldErrorSchema)
      .optional()
      .meta({ description: 'Invalid fields. Present on validation problems only.' }),
  })
  .meta({ id: 'Problem', description: 'RFC 9457 problem details.' });

export type ProblemFieldError = z.output<typeof problemFieldErrorSchema>;
export type Problem = z.output<typeof problemSchema>;

/** A problem plus optional extension members (RFC 9457 section 3.2), such as readiness checks. */
export type ProblemBody = Problem & { readonly [extension: string]: unknown };

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Registers `Problem` as an OpenAPI component (see `buildOpenApiDocument`). */
export class ProblemDto extends createZodDto(problemSchema) {}

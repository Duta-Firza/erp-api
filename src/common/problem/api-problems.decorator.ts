import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { PROBLEM_CONTENT_TYPE } from './problem.schema';

/**
 * Documents error responses as `application/problem+json` with the `Problem` schema. Name the codes
 * in the description, for example `{ 409: 'LAST_SUPER_ADMIN: ...' }`, so the web client knows them.
 */
export function ApiProblems(responses: Readonly<Record<number, string>>): MethodDecorator {
  return applyDecorators(
    ...Object.entries(responses).map(([status, description]) =>
      ApiResponse({
        status: Number(status),
        description,
        content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/Problem' } } },
      }),
    ),
  );
}

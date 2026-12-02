import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ZodSerializationException, ZodValidationException } from 'nestjs-zod';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProblemException } from './problem.exception';
import { problemTypeFor, toProblem } from './problem.mapper';
import { problemSchema } from './problem.schema';

const context = { instance: '/api/v1/things', requestId: 'req-1' };

function zodErrorFor(schema: z.ZodType, input: unknown): z.ZodError {
  const result = schema.safeParse(input);
  if (result.success) {
    throw new Error('expected the input to be invalid');
  }
  return result.error;
}

describe('problemTypeFor', () => {
  it('derives a relative problem type URI from the code', () => {
    expect(problemTypeFor('VALIDATION_FAILED')).toBe('/problems/validation-failed');
    expect(problemTypeFor('NOT_FOUND')).toBe('/problems/not-found');
  });
});

describe('toProblem', () => {
  it('maps a ProblemException with its own code, detail and extension members', () => {
    const problem = toProblem(
      new ProblemException({
        status: 409,
        code: 'LEAVE_OVERLAP',
        detail: 'The dates overlap another request.',
        extensions: { conflictingRequestId: 'abc', status: 999, code: 'HIJACK' },
      }),
      context,
    );
    expect(problem).toEqual({
      type: '/problems/leave-overlap',
      title: 'Conflict',
      status: 409,
      code: 'LEAVE_OVERLAP',
      detail: 'The dates overlap another request.',
      instance: '/api/v1/things',
      requestId: 'req-1',
      conflictingRequestId: 'abc',
    });
  });

  it('rejects problem codes that are not UPPER_SNAKE_CASE', () => {
    expect(() => new ProblemException({ status: 400, code: 'leave-overlap', detail: 'x' })).toThrow(
      /UPPER_SNAKE_CASE/,
    );
  });

  it('maps zod validation errors to 422 VALIDATION_FAILED with errors[]', () => {
    const schema = z.strictObject({
      name: z.string().min(1),
      period: z.strictObject({ start: z.iso.date() }),
      items: z.array(z.strictObject({ qty: z.int().positive() })),
    });
    const error = zodErrorFor(schema, {
      name: '',
      period: { start: '2026-13-01' },
      items: [{ qty: 0 }],
      extra: true,
      other: 1,
    });

    const problem = toProblem(new ZodValidationException(error), context);

    expect(problem).toMatchObject({
      type: '/problems/validation-failed',
      title: 'Validation failed',
      status: 422,
      code: 'VALIDATION_FAILED',
      detail: 'One or more fields are invalid.',
    });
    expect(problem.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'name', code: 'too_small' }),
        expect.objectContaining({ path: 'period.start', code: 'invalid_format' }),
        expect.objectContaining({ path: 'items.0.qty', code: 'too_small' }),
        { path: 'extra', code: 'unrecognized_keys', message: 'Unrecognized field: extra' },
        { path: 'other', code: 'unrecognized_keys', message: 'Unrecognized field: other' },
      ]),
    );
    expect(problem.errors).toHaveLength(5);
  });

  it.each([
    [new BadRequestException(), 400, 'BAD_REQUEST', 'The request is malformed.'],
    [new ForbiddenException(), 403, 'FORBIDDEN', 'You are not allowed to perform this action.'],
    [new NotFoundException(), 404, 'NOT_FOUND', 'The requested resource was not found.'],
    [new ConflictException('Code already used'), 409, 'CONFLICT', 'Code already used'],
    [new HttpException('Slow down', 429), 429, 'RATE_LIMITED', 'Slow down'],
    [new HttpException('Teapot', 418), 418, 'HTTP_418', 'Teapot'],
  ])('maps %o to %i %s', (exception, status, code, detail) => {
    expect(toProblem(exception, context)).toEqual({
      type: problemTypeFor(code),
      title: expect.any(String),
      status,
      code,
      detail,
      instance: context.instance,
      requestId: context.requestId,
    });
  });

  it('describes unknown routes without echoing the query string', () => {
    const problem = toProblem(new NotFoundException('Cannot GET /api/nope?token=abc'), context);
    expect(problem.detail).toBe('No route matches GET /api/nope.');
  });

  it('maps 4xx framework errors (for example invalid JSON) with their message', () => {
    const error = Object.assign(new Error('Body is not valid JSON'), {
      statusCode: 400,
      code: 'FST_ERR_CTP_INVALID_JSON_BODY',
    });
    expect(toProblem(error, context)).toMatchObject({
      status: 400,
      code: 'BAD_REQUEST',
      detail: 'Body is not valid JSON',
    });
  });

  it.each([
    ['a plain Error', new Error('connection to db-internal:5432 refused, password=hunter2')],
    ['an InternalServerErrorException', new InternalServerErrorException('stack trace here')],
    ['a response serialization failure', new ZodSerializationException(new Error('leak'))],
    ['a non-error value', 'boom'],
    ['an error with a bogus status', Object.assign(new Error('x'), { statusCode: 9000 })],
  ])('hides the internals of %s behind 500 INTERNAL_ERROR', (_label, exception) => {
    const problem = toProblem(exception, context);
    expect(problem).toEqual({
      type: '/problems/internal-error',
      title: 'Internal server error',
      status: 500,
      code: 'INTERNAL_ERROR',
      detail: 'An unexpected error occurred.',
      instance: context.instance,
      requestId: context.requestId,
    });
  });

  it('produces bodies that match the documented Problem schema', () => {
    const samples = [
      toProblem(new NotFoundException(), context),
      toProblem(new Error('x'), context),
      toProblem(
        new ZodValidationException(zodErrorFor(z.strictObject({ a: z.string() }), {})),
        context,
      ),
    ];
    for (const sample of samples) {
      expect(problemSchema.safeParse(sample).success).toBe(true);
    }
  });
});

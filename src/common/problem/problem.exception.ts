import { HttpException } from '@nestjs/common';
import { PROBLEM_CODE_PATTERN, type ProblemFieldError } from './problem.schema';

export interface ProblemOptions {
  readonly status: number;
  /** Stable UPPER_SNAKE_CASE code, for example `LEAVE_BALANCE_INSUFFICIENT`. */
  readonly code: string;
  /** Defaults to the standard title for the status. */
  readonly title?: string;
  readonly detail: string;
  readonly errors?: readonly ProblemFieldError[];
  /** Extension members added to the problem body. They must not contain internal details. */
  readonly extensions?: Readonly<Record<string, unknown>>;
  /** Response headers sent with the problem, for example `Retry-After`. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly cause?: unknown;
}

/**
 * Throw this for every expected error that needs its own code. The global filter turns it into an
 * `application/problem+json` response.
 */
export class ProblemException extends HttpException {
  readonly problem: ProblemOptions;

  constructor(problem: ProblemOptions) {
    if (!PROBLEM_CODE_PATTERN.test(problem.code)) {
      throw new Error(`Problem code must be UPPER_SNAKE_CASE, got "${problem.code}"`);
    }
    super(problem.detail, problem.status, { cause: problem.cause });
    this.problem = problem;
  }
}

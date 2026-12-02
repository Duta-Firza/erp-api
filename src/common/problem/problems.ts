import { ProblemException } from './problem.exception';

/** `422` with one field error whose code is the problem code (`WORK_LOCATION_CODE_TAKEN` on `code`). */
export function fieldProblem(code: string, path: string, message: string): ProblemException {
  return new ProblemException({
    status: 422,
    code,
    detail: message,
    errors: [{ path, code, message }],
  });
}

/** `404 NOT_FOUND`: the record does not exist or is not visible (never leaks other tenants). */
export function notFoundProblem(detail: string): ProblemException {
  return new ProblemException({ status: 404, code: 'NOT_FOUND', detail });
}

/** `409` with a stable code and, optionally, extension members such as counts. */
export function conflictProblem(
  code: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ProblemException {
  return new ProblemException({
    status: 409,
    code,
    detail,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

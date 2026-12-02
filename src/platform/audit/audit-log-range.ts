import { ProblemException } from '../../common/problem/problem.exception';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Default range of the viewers: the last 30 days. */
export const DEFAULT_RANGE_MS = 30 * DAY_MS;
/** Longest range: 1 year (366 days, for leap years), so queries stay on the indexes. */
export const MAX_RANGE_MS = 366 * DAY_MS;

/**
 * The date range of an audit query (PLT-01): `to` defaults to now and `from` to 30 days before `to`;
 * `from` must be before `to`, and the range at most 1 year.
 */
export function auditRange(
  input: { from?: string | undefined; to?: string | undefined },
  now: Date = new Date(),
): { from: Date; to: Date } {
  const to = input.to === undefined ? now : new Date(input.to);
  const from =
    input.from === undefined ? new Date(to.getTime() - DEFAULT_RANGE_MS) : new Date(input.from);
  if (from.getTime() >= to.getTime()) {
    throw rangeProblem('AUDIT_RANGE_INVALID', '`from` must be before `to`.');
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
    throw rangeProblem('AUDIT_RANGE_TOO_LONG', 'The date range may span at most 1 year.');
  }
  return { from, to };
}

function rangeProblem(code: string, message: string): ProblemException {
  return new ProblemException({
    status: 422,
    code,
    detail: message,
    errors: [{ path: 'from', code, message }],
  });
}

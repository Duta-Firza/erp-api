import { ProblemException } from '../../common/problem/problem.exception';
import type { IsoWeekday } from '../../db/schema';

/**
 * The work week as stored (ORG-07): distinct ISO weekdays in ascending order. An empty week answers
 * `422 WORK_WEEK_EMPTY` on `workWeek`.
 */
export function normalizeWorkWeek(days: readonly IsoWeekday[]): IsoWeekday[] {
  const week = [...new Set(days)].sort((a, b) => a - b);
  if (week.length === 0) {
    throw new ProblemException({
      status: 422,
      code: 'WORK_WEEK_EMPTY',
      detail: 'The work week needs at least one day.',
      errors: [{ path: 'workWeek', code: 'WORK_WEEK_EMPTY', message: 'Choose at least one day' }],
    });
  }
  return week;
}

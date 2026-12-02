import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import { normalizeWorkWeek } from './work-week';

describe('normalizeWorkWeek (ORG-07)', () => {
  it('sorts the days and drops duplicates', () => {
    expect(normalizeWorkWeek([5, 1, 3, 1, 7])).toEqual([1, 3, 5, 7]);
    expect(normalizeWorkWeek([1, 2, 3, 4, 5, 6, 7])).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(normalizeWorkWeek([6])).toEqual([6]);
  });

  it('refuses an empty week with WORK_WEEK_EMPTY on workWeek', () => {
    try {
      normalizeWorkWeek([]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemException);
      expect((error as ProblemException).problem).toMatchObject({
        status: 422,
        code: 'WORK_WEEK_EMPTY',
        errors: [{ path: 'workWeek', code: 'WORK_WEEK_EMPTY' }],
      });
    }
  });
});

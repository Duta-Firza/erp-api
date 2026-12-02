import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import { auditRange } from './audit-log-range';

const now = new Date('2026-12-02T00:00:00Z');

function problemCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ProblemException ? error.problem.code : undefined;
  }
  return undefined;
}

describe('auditRange', () => {
  it('defaults to the last 30 days', () => {
    expect(auditRange({}, now)).toEqual({ from: new Date('2026-11-02T00:00:00Z'), to: now });
  });

  it('defaults from to 30 days before an explicit to', () => {
    expect(auditRange({ to: '2026-06-30T00:00:00+07:00' }, now).from).toEqual(
      new Date('2026-05-30T17:00:00Z'),
    );
  });

  it('accepts a full year and refuses more', () => {
    expect(problemCode(() => auditRange({ from: '2025-12-02T00:00:00Z' }, now))).toBeUndefined();
    expect(problemCode(() => auditRange({ from: '2025-11-30T00:00:00Z' }, now))).toBe(
      'AUDIT_RANGE_TOO_LONG',
    );
  });

  it('refuses from after to', () => {
    expect(problemCode(() => auditRange({ from: '2026-12-03T00:00:00Z' }, now))).toBe(
      'AUDIT_RANGE_INVALID',
    );
  });
});

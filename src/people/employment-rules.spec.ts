import { describe, expect, it } from 'vitest';
import {
  canEditPersonData,
  contractEndDateProblem,
  endsImmediately,
  isDueForClosing,
  isPositionActive,
  localDate,
  managerProblem,
  normalizePhone,
  reassignmentProblem,
} from './employment-rules';

describe('localDate', () => {
  // 2026-12-02T16:30:00Z is 23:30 in Jakarta, 00:30 the next day in Makassar and 01:30 in Jayapura.
  const instant = new Date('2026-12-02T16:30:00Z');

  it('gives the calendar date in each Indonesian timezone', () => {
    expect(localDate('Asia/Jakarta', instant)).toBe('2026-12-02');
    expect(localDate('Asia/Makassar', instant)).toBe('2026-12-03');
    expect(localDate('Asia/Jayapura', instant)).toBe('2026-12-03');
  });
});

describe('end-date and status logic (PPL-01)', () => {
  it('ends an employment at once for an end date today or earlier', () => {
    expect(endsImmediately('2026-12-02', '2026-12-02')).toBe(true);
    expect(endsImmediately('2026-11-30', '2026-12-02')).toBe(true);
    expect(endsImmediately('2026-12-03', '2026-12-02')).toBe(false);
  });

  it('lets the daily job close an employment on the day after its end date', () => {
    expect(isDueForClosing('2026-12-02', '2026-12-02')).toBe(false);
    expect(isDueForClosing('2026-12-02', '2026-12-03')).toBe(true);
    expect(isDueForClosing(null, '2026-12-03')).toBe(false);
  });

  it('keeps a position active while its end date is null or in the future', () => {
    expect(isPositionActive(null, '2026-12-02')).toBe(true);
    expect(isPositionActive('2026-12-03', '2026-12-02')).toBe(true);
    expect(isPositionActive('2026-12-02', '2026-12-02')).toBe(false);
  });

  it('allows a contract end date only for contract, probation and intern, after joining', () => {
    expect(contractEndDateProblem('contract', '2026-01-01', '2026-12-31')).toBeNull();
    expect(contractEndDateProblem('intern', '2026-01-01', '2026-01-01')).toBeNull();
    expect(contractEndDateProblem('permanent', '2026-01-01', null)).toBeNull();
    expect(contractEndDateProblem('permanent', '2026-01-01', '2026-12-31')).not.toBeNull();
    expect(contractEndDateProblem('freelance', '2026-01-01', '2026-12-31')).not.toBeNull();
    expect(contractEndDateProblem('probation', '2026-06-01', '2026-05-31')).not.toBeNull();
  });
});

describe('manager rules (PPL-01)', () => {
  // A ← B ← C (C reports to B, B to A); D reports to nobody.
  const managers = new Map<string, string | null>([
    ['A', null],
    ['B', 'A'],
    ['C', 'B'],
    ['D', null],
  ]);

  it('refuses the employee themselves and someone who is not an active employee', () => {
    expect(managerProblem('B', 'B', managers)).toBe('invalid');
    expect(managerProblem('B', 'Z', managers)).toBe('invalid');
  });

  it('refuses a manager below the employee in the reporting line', () => {
    expect(managerProblem('A', 'B', managers)).toBe('cycle');
    expect(managerProblem('A', 'C', managers)).toBe('cycle');
  });

  it('accepts a manager elsewhere in the company', () => {
    expect(managerProblem('C', 'D', managers)).toBeNull();
    expect(managerProblem('D', 'C', managers)).toBeNull();
  });

  it('checks a reassignment of reports when someone leaves', () => {
    // B leaves; C (B's report) moves to D: fine. To A: fine. To C itself: a cycle.
    expect(reassignmentProblem('B', ['C'], 'D', managers)).toBeNull();
    expect(reassignmentProblem('B', ['C'], 'A', managers)).toBeNull();
    expect(reassignmentProblem('B', ['C'], 'C', managers)).toBe('cycle');
    expect(reassignmentProblem('B', ['C'], 'B', managers)).toBe('invalid');
    expect(reassignmentProblem('B', ['C'], 'Z', managers)).toBe('invalid');
    // A leaves; B moves to C, who reports to B: a cycle.
    expect(reassignmentProblem('A', ['B'], 'C', managers)).toBe('cycle');
  });
});

describe('person-data edit rule (PPL-01)', () => {
  const base = {
    isGroupSuperAdmin: false,
    lastLoginAt: null,
    activeEmploymentCount: 1,
    thisEmploymentActive: true,
  };

  it('lets HR edit an account that never signed in and has no other active employment', () => {
    expect(canEditPersonData(base)).toBe(true);
    expect(
      canEditPersonData({ ...base, activeEmploymentCount: 0, thisEmploymentActive: false }),
    ).toBe(true);
  });

  it('locks the data once the person signed in or works for another company', () => {
    expect(canEditPersonData({ ...base, lastLoginAt: new Date() })).toBe(false);
    expect(canEditPersonData({ ...base, activeEmploymentCount: 2 })).toBe(false);
    expect(
      canEditPersonData({ ...base, activeEmploymentCount: 1, thisEmploymentActive: false }),
    ).toBe(false);
  });

  it('always lets a Group Super Admin edit', () => {
    expect(
      canEditPersonData({
        ...base,
        isGroupSuperAdmin: true,
        lastLoginAt: new Date(),
        activeEmploymentCount: 3,
      }),
    ).toBe(true);
  });
});

describe('normalizePhone', () => {
  it.each([
    ['+62 812-3456-7890', '+6281234567890'],
    ['0812 3456 7890', '+6281234567890'],
    ['(021) 555.1234', '+62215551234'],
    ['+1 415 555 0100', '+14155550100'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(['12345', '+0812345678', 'phone', '+62 812 3456 7890 1234 5'])('refuses %s', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});

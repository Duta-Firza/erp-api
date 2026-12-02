import { describe, expect, it } from 'vitest';
import { canSeeEmploymentFields, canSeeProfile, MANAGER_CHAIN_DEPTH } from './visibility';

const member = (employeeId: string | null) => ({ employeeId, canReadEmployees: false });

describe('canSeeEmploymentFields (PPL-03)', () => {
  // budi reports to siti, who reports to andi.
  const chainOfBudi = ['siti', 'andi'];

  it('shows them to the person themselves', () => {
    expect(canSeeEmploymentFields(member('budi'), 'budi', chainOfBudi)).toBe(true);
  });

  it('shows them to the direct and the indirect manager', () => {
    expect(canSeeEmploymentFields(member('siti'), 'budi', chainOfBudi)).toBe(true);
    expect(canSeeEmploymentFields(member('andi'), 'budi', chainOfBudi)).toBe(true);
  });

  it('hides them from peers and reports', () => {
    expect(canSeeEmploymentFields(member('dewi'), 'budi', chainOfBudi)).toBe(false);
    expect(canSeeEmploymentFields(member('budi'), 'siti', ['andi'])).toBe(false);
  });

  it('shows them to holders of people.employee.read, employed or not', () => {
    expect(canSeeEmploymentFields({ employeeId: null, canReadEmployees: true }, 'budi', [])).toBe(
      true,
    );
    expect(canSeeEmploymentFields({ employeeId: 'dewi', canReadEmployees: true }, 'budi', [])).toBe(
      true,
    );
  });

  it('hides them from role-only members without the permission', () => {
    expect(canSeeEmploymentFields(member(null), 'budi', chainOfBudi)).toBe(false);
  });

  it('walks at most ten levels up', () => {
    const chain = Array.from({ length: 12 }, (_, index) => `m${index + 1}`);
    expect(canSeeEmploymentFields(member(`m${MANAGER_CHAIN_DEPTH}`), 'x', chain)).toBe(true);
    expect(canSeeEmploymentFields(member(`m${MANAGER_CHAIN_DEPTH + 1}`), 'x', chain)).toBe(false);
  });
});

describe('canSeeProfile (PPL-03)', () => {
  it('shows active employees to every member and ended ones to HR only', () => {
    expect(canSeeProfile('active', { canReadEmployees: false })).toBe(true);
    expect(canSeeProfile('ended', { canReadEmployees: false })).toBe(false);
    expect(canSeeProfile('ended', { canReadEmployees: true })).toBe(true);
  });
});

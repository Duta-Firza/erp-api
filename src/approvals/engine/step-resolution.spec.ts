import { describe, expect, it } from 'vitest';
import {
  flowStructureErrors,
  MAX_MANAGER_LEVEL,
  managerAt,
  resolverKey,
  resolveStep,
  type StepCandidates,
} from './step-resolution';

const R = 'requester';
const none = { skipRepeatedApprover: true, approvedEarlier: new Set<string>() };

function candidates(overrides: Partial<StepCandidates>): StepCandidates {
  return { resolved: [], hrAdmins: [], companyAdmins: [], ...overrides };
}

describe('resolveStep (APR-01)', () => {
  it.each([
    [
      'the resolver’s approvers',
      { resolved: ['m'] },
      { outcome: 'approvers', source: 'resolver', approvers: ['m'] },
    ],
    [
      'the requester removed from a set',
      { resolved: [R, 'm'] },
      { outcome: 'approvers', source: 'resolver', approvers: ['m'] },
    ],
    [
      'a self skip when only the requester resolves',
      { resolved: [R], hrAdmins: ['h'] },
      { outcome: 'skip', reason: 'self' },
    ],
    [
      'the HR Admins when nobody resolves',
      { hrAdmins: ['h1', 'h2'], companyAdmins: ['a'] },
      { outcome: 'approvers', source: 'fallback_hr_admin', approvers: ['h1', 'h2'] },
    ],
    [
      'the HR Admins without the requester',
      { hrAdmins: [R, 'h'] },
      { outcome: 'approvers', source: 'fallback_hr_admin', approvers: ['h'] },
    ],
    [
      'the Company Admins without HR Admins',
      { hrAdmins: [R], companyAdmins: ['a'] },
      { outcome: 'approvers', source: 'fallback_company_admin', approvers: ['a'] },
    ],
    [
      'a self skip when the fallback found only the requester',
      { hrAdmins: [R], companyAdmins: [R] },
      { outcome: 'skip', reason: 'self' },
    ],
    ['needs_assignment when nobody can approve', {}, { outcome: 'needs_assignment' }],
  ] as const)('gives %s', (_label, input, expected) => {
    expect(resolveStep(candidates(input), R, none)).toEqual(expected);
  });

  it('skips a step whose approvers all approved an earlier step', () => {
    const approvedEarlier = new Set(['m']);
    expect(
      resolveStep(candidates({ resolved: ['m'] }), R, {
        skipRepeatedApprover: true,
        approvedEarlier,
      }),
    ).toEqual({ outcome: 'skip', reason: 'already_approved' });
    expect(
      resolveStep(candidates({ resolved: ['m', 'n'] }), R, {
        skipRepeatedApprover: true,
        approvedEarlier,
      }),
    ).toMatchObject({ outcome: 'approvers', approvers: ['m', 'n'] });
    expect(
      resolveStep(candidates({ resolved: ['m'] }), R, {
        skipRepeatedApprover: false,
        approvedEarlier,
      }),
    ).toMatchObject({ outcome: 'approvers', approvers: ['m'] });
  });

  it('applies the repeated-approver rule to fallback approvers too', () => {
    expect(
      resolveStep(candidates({ hrAdmins: ['h'] }), R, {
        skipRepeatedApprover: true,
        approvedEarlier: new Set(['h']),
      }),
    ).toEqual({ outcome: 'skip', reason: 'already_approved' });
  });
});

describe('the manager walk', () => {
  const chain = ['m1', 'm2', 'm3'];

  it('finds the manager n levels up, and nobody past the top', () => {
    expect(managerAt(chain, 1)).toBe('m1');
    expect(managerAt(chain, 3)).toBe('m3');
    expect(managerAt(chain, 4)).toBeUndefined();
  });

  it('never walks past ten levels', () => {
    const long = Array.from({ length: 15 }, (_, index) => `m${index + 1}`);
    expect(managerAt(long, MAX_MANAGER_LEVEL)).toBe('m10');
    expect(managerAt(long, 11)).toBeUndefined();
    expect(managerAt(long, 0)).toBeUndefined();
  });
});

describe('flow validation', () => {
  it('accepts 1 to 5 distinct steps', () => {
    expect(
      flowStructureErrors([
        { resolver: { type: 'direct_manager' } },
        { resolver: { type: 'role', role: 'hr_admin' } },
      ]),
    ).toEqual([]);
  });

  it('refuses the same resolver twice and too many steps', () => {
    expect(
      flowStructureErrors([
        { resolver: { type: 'manager_level_n', level: 2 } },
        { resolver: { type: 'manager_level_n', level: 2 } },
      ]),
    ).toEqual([
      {
        path: 'steps.1.resolver',
        code: 'duplicate_step',
        message: 'The same approver rule appears twice.',
      },
    ]);
    const six = Array.from({ length: 6 }, (_, level) => ({
      resolver: { type: 'manager_level_n' as const, level: level + 2 },
    }));
    expect(flowStructureErrors(six).map((error) => error.code)).toEqual(['too_many_steps']);
    expect(flowStructureErrors([]).map((error) => error.code)).toEqual(['too_many_steps']);
  });

  it('keys resolvers by their kind and target', () => {
    expect(resolverKey({ type: 'role', role: 'hr_admin' })).not.toBe(
      resolverKey({ type: 'role', role: 'company_admin' }),
    );
    expect(resolverKey({ type: 'direct_manager' })).not.toBe(
      resolverKey({ type: 'manager_level_n', level: 2 }),
    );
  });
});

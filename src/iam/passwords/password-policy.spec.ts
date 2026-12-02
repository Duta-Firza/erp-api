import { describe, expect, it } from 'vitest';
import { checkPassword, describePasswordProblem, passwordPolicyProblem } from './password-policy';

describe('password policy', () => {
  it('needs at least 10 characters', () => {
    expect(checkPassword('short-pw1')).toEqual(['too_short']);
    expect(checkPassword('long-enough-pw')).toEqual([]);
    // Characters, not bytes.
    expect(checkPassword('ééééééééé')).toEqual(['too_short']);
  });

  it.each(['password123', 'PASSWORD123', '1234567890', 'qwertyuiop', ' Password123 '])(
    'refuses the common password %j',
    (password) => {
      expect(checkPassword(password)).toEqual(['too_common']);
    },
  );

  it('accepts an uncommon password and refuses an absurdly long one', () => {
    expect(checkPassword('Kopi-tubruk-di-Makassar')).toEqual([]);
    expect(checkPassword('x'.repeat(1025))).toEqual(['too_long']);
  });

  it('refuses the account email in any letter case (ORG-01)', () => {
    expect(
      checkPassword('Ayu.Lestari@Example.test', { email: 'ayu.lestari@example.test' }),
    ).toEqual(['same_as_email']);
    expect(checkPassword('ayu.lestari@example.test')).toEqual([]);
    expect(checkPassword('Kopi-tubruk-di-Makassar', { email: 'ayu@example.test' })).toEqual([]);
  });

  it('explains each problem', () => {
    expect(describePasswordProblem('too_short')).toMatch(/at least 10/);
    expect(describePasswordProblem('too_common')).toMatch(/too common/);
    expect(describePasswordProblem('same_as_email')).toMatch(/email/);
  });

  it('builds a 422 PASSWORD_POLICY_VIOLATED with one field error per problem', () => {
    const problem = passwordPolicyProblem(['too_common'], 'newPassword');
    expect(problem.getStatus()).toBe(422);
    expect(problem.problem).toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATED',
      errors: [{ path: 'newPassword', code: 'too_common' }],
    });
  });
});

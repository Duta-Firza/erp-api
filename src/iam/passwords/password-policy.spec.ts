import { describe, expect, it } from 'vitest';
import { checkPassword, describePasswordProblem } from './password-policy';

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

  it('explains each problem', () => {
    expect(describePasswordProblem('too_short')).toMatch(/at least 10/);
    expect(describePasswordProblem('too_common')).toMatch(/too common/);
  });
});

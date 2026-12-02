import { Injectable } from '@nestjs/common';
import commonPasswords from './common-passwords.json';

/** security.md: at least 10 characters, and not on the common-password list. */
export const PASSWORD_MIN_LENGTH = 10;
/** An upper bound, so nobody can make the server hash megabytes. */
export const PASSWORD_MAX_LENGTH = 1024;

export type PasswordProblem = 'too_short' | 'too_long' | 'too_common';

/**
 * Bundled list: SecLists' NCSC top 100k (MIT licence, see common-passwords.LICENSE.txt), reduced to
 * entries of 10 or more characters, lower-cased.
 */
const COMMON = new Set<string>(commonPasswords);

export function checkPassword(password: string): PasswordProblem[] {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) {
    return ['too_short'];
  }
  if (length > PASSWORD_MAX_LENGTH) {
    return ['too_long'];
  }
  return COMMON.has(password.trim().toLowerCase()) ? ['too_common'] : [];
}

export function describePasswordProblem(problem: PasswordProblem): string {
  switch (problem) {
    case 'too_short':
      return `The password must have at least ${PASSWORD_MIN_LENGTH} characters.`;
    case 'too_long':
      return `The password must have at most ${PASSWORD_MAX_LENGTH} characters.`;
    case 'too_common':
      return 'The password is too common. Choose another one.';
  }
}

/** The password policy as a service, for code that injects it. */
@Injectable()
export class PasswordPolicy {
  check(password: string): PasswordProblem[] {
    return checkPassword(password);
  }
}

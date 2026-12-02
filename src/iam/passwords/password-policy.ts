import { Injectable } from '@nestjs/common';
import { ProblemException } from '../../common/problem/problem.exception';
import commonPasswords from './common-passwords.json';

/**
 * security.md and ORG-01: at least 10 characters, not on the common-password list, and not the
 * account's email address.
 */
export const PASSWORD_MIN_LENGTH = 10;
/** An upper bound, so nobody can make the server hash megabytes. */
export const PASSWORD_MAX_LENGTH = 1024;

export type PasswordProblem = 'too_short' | 'too_long' | 'too_common' | 'same_as_email';

/**
 * Bundled list: SecLists' NCSC top 100k (MIT licence, see common-passwords.LICENSE.txt), reduced to
 * entries of 10 or more characters, lower-cased.
 */
const COMMON = new Set<string>(commonPasswords);

/** The policy problems of a password, empty when it passes. Give `email` to refuse the address. */
export function checkPassword(
  password: string,
  account: { email?: string } = {},
): PasswordProblem[] {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) {
    return ['too_short'];
  }
  if (length > PASSWORD_MAX_LENGTH) {
    return ['too_long'];
  }
  const normalized = password.trim().toLowerCase();
  if (account.email !== undefined && normalized === account.email.trim().toLowerCase()) {
    return ['same_as_email'];
  }
  return COMMON.has(normalized) ? ['too_common'] : [];
}

export function describePasswordProblem(problem: PasswordProblem): string {
  switch (problem) {
    case 'too_short':
      return `The password must have at least ${PASSWORD_MIN_LENGTH} characters.`;
    case 'too_long':
      return `The password must have at most ${PASSWORD_MAX_LENGTH} characters.`;
    case 'too_common':
      return 'The password is too common. Choose another one.';
    case 'same_as_email':
      return 'The password must not be the email address.';
  }
}

/**
 * `422 PASSWORD_POLICY_VIOLATED` with one field error per problem, whose code is the problem
 * (`too_short`, `too_long`, `too_common`, `same_as_email`), so the web app can explain it.
 */
export function passwordPolicyProblem(
  problems: readonly PasswordProblem[],
  path: string,
): ProblemException {
  return new ProblemException({
    status: 422,
    code: 'PASSWORD_POLICY_VIOLATED',
    detail: 'The new password does not meet the password policy.',
    errors: problems.map((problem) => ({
      path,
      code: problem,
      message: describePasswordProblem(problem),
    })),
  });
}

/** The password policy as a service, for code that injects it. */
@Injectable()
export class PasswordPolicy {
  check(password: string, account: { email?: string } = {}): PasswordProblem[] {
    return checkPassword(password, account);
  }
}

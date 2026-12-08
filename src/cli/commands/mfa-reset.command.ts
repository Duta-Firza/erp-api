import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { MfaEnrollmentService } from '../../iam/mfa/mfa-enrollment.service';
import { UsersService } from '../../iam/users/users.service';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli mfa:reset --email <email> --reason "<text>"` (OPS-05): the way back when the only Group
 * Super Admin loses their phone and their recovery codes. The same reset as
 * `POST /group/users/{id}/mfa/reset`: the secret and the codes are deleted, every session is
 * revoked, and `user · mfa_reset` is audited with `actor_type = 'cli'` and the reason.
 */
export async function runMfaReset(
  app: INestApplicationContext,
  options: { readonly email: string; readonly reason: string },
  io: Pick<CliIo, 'out'>,
): Promise<{ revokedSessions: number }> {
  const reason = options.reason.trim();
  if (reason.length < 5 || reason.length > 500) {
    throw new CliError('mfa:reset needs a --reason of 5 to 500 characters.', 2);
  }
  return runWithContext(cliContext('mfa:reset'), async () => {
    const user = await app.get(UsersService).findByEmail(options.email);
    if (user === undefined) {
      throw new CliError('No user has that email address.');
    }
    try {
      const result = await app.get(MfaEnrollmentService).reset(user.id, reason, { type: 'cli' });
      io.out(
        `Two-step verification reset for ${user.email}; ${result.revokedSessions} session(s) ` +
          'revoked. They set it up again at their next sign-in if their role requires it.',
      );
      return result;
    } catch (error) {
      if (error instanceof ProblemException && error.problem.code === 'MFA_NOT_ENABLED') {
        throw new CliError(`${user.email} has no active two-step verification.`);
      }
      throw error;
    }
  });
}

import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { PasswordHasher } from '../../iam/passwords/password-hasher';
import { UsersService } from '../../iam/users/users.service';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli user:set-password` (ORG-01): break-glass password reset until IAM-02 exists. Revokes the
 * user's sessions and audits `user · password_reset` with `actor_type = 'cli'`.
 */
export async function runSetPassword(
  app: INestApplicationContext,
  options: { readonly email: string },
  io: CliIo,
): Promise<{ revokedSessions: number }> {
  return runWithContext(cliContext('user:set-password'), async () => {
    const users = app.get(UsersService);
    const user = await users.findByEmail(options.email);
    if (user === undefined) {
      throw new CliError('No user has that email address.');
    }
    const passwordHash = await app.get(PasswordHasher).hash(await io.readNewPassword());
    const revokedSessions = await users.resetPassword(user.id, passwordHash);
    io.out(`Password set for ${user.email}; ${revokedSessions} session(s) revoked.`);
    return { revokedSessions };
  });
}

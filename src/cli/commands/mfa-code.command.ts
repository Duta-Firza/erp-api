import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import type { AppEnv } from '../../config/env';
import { MfaService } from '../../iam/mfa/mfa.service';
import { TOTP_PERIOD_SECONDS } from '../../iam/mfa/totp';
import { UsersService } from '../../iam/users/users.service';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli mfa:code --email <email>` (OPS-05): prints the current 6-digit code of an account with
 * 2FA, so local admins can sign in without an authenticator app. Development only: refused when
 * `NODE_ENV=production`. Reads only; nothing is audited.
 */
export async function runMfaCode(
  app: INestApplicationContext,
  env: Pick<AppEnv, 'NODE_ENV'>,
  options: { readonly email: string },
  io: Pick<CliIo, 'out'>,
  now: Date = new Date(),
): Promise<string> {
  if (env.NODE_ENV === 'production') {
    throw new CliError('mfa:code is for development and refuses to run when NODE_ENV=production.');
  }
  return runWithContext(cliContext('mfa:code'), async () => {
    const user = await app.get(UsersService).findByEmail(options.email);
    if (user === undefined) {
      throw new CliError('No user has that email address.');
    }
    const code = await app.get(MfaService).currentCode(user.id, now);
    if (code === null) {
      throw new CliError(`${user.email} has no two-factor authentication.`);
    }
    const secondsLeft =
      TOTP_PERIOD_SECONDS - (Math.floor(now.getTime() / 1000) % TOTP_PERIOD_SECONDS);
    io.out(`${code}  (${user.email}, valid for about ${secondsLeft} more seconds)`);
    return code;
  });
}

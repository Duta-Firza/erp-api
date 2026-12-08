import type { INestApplicationContext } from '@nestjs/common';
import { cliContext, runWithContext } from '../../common/context/request-context';
import { MfaService } from '../../iam/mfa/mfa.service';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli mfa:rotate-key` (OPS-05, ADR 0016): after setting a new `MFA_ENCRYPTION_KEY` and moving
 * the old one to `MFA_ENCRYPTION_KEY_PREVIOUS`, re-seals every TOTP secret with the new key. Then
 * the previous key can be removed. Fails (exit 1) when some secret cannot be opened with either key.
 */
export async function runMfaRotateKey(
  app: INestApplicationContext,
  io: Pick<CliIo, 'out'>,
): Promise<{ rotated: number }> {
  return runWithContext(cliContext('mfa:rotate-key'), async () => {
    const result = await app.get(MfaService).rotateKeys();
    io.out(`Re-encrypted ${result.rotated} secret(s) with key ${result.keyId}.`);
    if (result.unreadable.length > 0) {
      throw new CliError(
        `${result.unreadable.length} secret(s) could not be opened with MFA_ENCRYPTION_KEY or ` +
          'MFA_ENCRYPTION_KEY_PREVIOUS (users: ' +
          `${result.unreadable.join(', ')}). Reset their 2FA with mfa:reset.`,
      );
    }
    return { rotated: result.rotated };
  });
}

import { Injectable } from '@nestjs/common';
import { ProblemException } from '../../common/problem/problem.exception';
import { PasswordChangeThrottle } from '../accounts/password-change-throttle';
import { PasswordHasher } from '../passwords/password-hasher';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';

/** A sign-in this recent needs no password for 2FA changes (OPS-05). */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/** Whether a session that signed in at `createdAt` must confirm the password at `now`. */
export function reauthRequired(createdAt: Date | undefined, now: Date = new Date()): boolean {
  return createdAt === undefined || now.getTime() - createdAt.getTime() > RECENT_SIGN_IN_MS;
}

/**
 * The recent sign-in rule (OPS-05): starting a setup, new recovery codes and turning 2FA off ask
 * for the password unless the session signed in less than 10 minutes ago, so a stolen session
 * cannot bind the account to another phone. Wrong passwords share the password change counter of
 * IAM-02 (5 in 15 minutes lock these actions for 15 minutes, `429`).
 */
@Injectable()
export class MfaReauth {
  constructor(
    private readonly sessions: SessionsService,
    private readonly users: UsersService,
    private readonly hasher: PasswordHasher,
    private readonly throttle: PasswordChangeThrottle,
  ) {}

  async required(sessionId: string, now: Date = new Date()): Promise<boolean> {
    return reauthRequired(await this.sessions.createdAtOf(sessionId), now);
  }

  /**
   * Passes when the sign-in is recent or the password is right. `422 CURRENT_PASSWORD_REQUIRED`
   * without a password, `422 CURRENT_PASSWORD_INVALID` for a wrong one.
   */
  async ensure(
    userId: string,
    sessionId: string,
    currentPassword: string | undefined,
  ): Promise<void> {
    if (!(await this.required(sessionId))) {
      return;
    }
    if (currentPassword === undefined) {
      throw new ProblemException({
        status: 422,
        code: 'CURRENT_PASSWORD_REQUIRED',
        detail: 'Confirm your password to continue.',
        errors: [
          {
            path: 'currentPassword',
            code: 'CURRENT_PASSWORD_REQUIRED',
            message: 'Confirm your password',
          },
        ],
      });
    }
    await this.throttle.guard(userId, async () => {
      const user = await this.users.findById(userId);
      const valid =
        user?.passwordHash === null || user?.passwordHash === undefined
          ? await this.hasher.verifyDummy(currentPassword)
          : await this.hasher.verify(user.passwordHash, currentPassword);
      if (!valid) {
        throw new ProblemException({
          status: 422,
          code: 'CURRENT_PASSWORD_INVALID',
          detail: 'The current password is incorrect.',
          errors: [
            {
              path: 'currentPassword',
              code: 'CURRENT_PASSWORD_INVALID',
              message: 'The current password is incorrect.',
            },
          ],
        });
      }
    });
  }
}

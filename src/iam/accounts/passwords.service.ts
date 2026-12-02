import { Injectable, Logger } from '@nestjs/common';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import { PasswordHasher } from '../passwords/password-hasher';
import { checkPassword, passwordPolicyProblem } from '../passwords/password-policy';
import { UsersService } from '../users/users.service';
import { UserTokensService } from './user-tokens.service';

/** `422 TOKEN_INVALID`: unknown, expired, used or revoked (one answer for all, IAM-02 and IAM-03). */
export function tokenInvalidProblem(): ProblemException {
  return new ProblemException({
    status: 422,
    code: 'TOKEN_INVALID',
    detail: 'This link is invalid or has expired.',
  });
}

/** Setting a password with a reset token, and changing one's own password (IAM-02). */
@Injectable()
export class PasswordsService {
  private readonly logger = new Logger(PasswordsService.name);

  constructor(
    private readonly db: DbContext,
    private readonly users: UsersService,
    private readonly tokens: UserTokensService,
    private readonly hasher: PasswordHasher,
  ) {}

  /**
   * Confirms a password reset: the token must be a usable `password_reset` token of an active user,
   * and the new password must meet the policy. Sets the password, uses the token, revokes **every**
   * session and the user's other unused tokens, and audits `user · password_reset`. A user who never
   * had a password is activated this way (the email proves ownership).
   */
  async confirmReset(token: string, newPassword: string): Promise<void> {
    await this.db.transaction(async () => {
      const now = new Date();
      const found = await this.tokens.findUsable(token, 'password_reset', now);
      if (!found.usable) {
        this.logger.warn(`Password reset refused: ${found.rejection} token`);
        throw tokenInvalidProblem();
      }
      const user = await this.users.findById(found.row.userId);
      if (user === undefined || user.status !== 'active') {
        throw tokenInvalidProblem();
      }
      const problems = checkPassword(newPassword, { email: user.email });
      if (problems.length > 0) {
        throw passwordPolicyProblem(problems, 'newPassword');
      }
      await this.tokens.consume(found.row.id, now);
      await this.users.resetPassword(user.id, await this.hasher.hash(newPassword), {
        actorUserId: user.id,
        metadata: { via: 'reset_token', activated: user.passwordHash === null },
      });
    });
  }

  /**
   * Changes the signed-in user's password after checking the current one (`422
   * CURRENT_PASSWORD_INVALID`) and the policy. Every **other** session is revoked.
   */
  async change(
    userId: string,
    sessionId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.users.findById(userId);
    if (user === undefined) {
      throw new Error('change() needs an existing user');
    }
    const valid =
      user.passwordHash === null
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
    const problems = checkPassword(newPassword, { email: user.email });
    if (problems.length > 0) {
      throw passwordPolicyProblem(problems, 'newPassword');
    }
    await this.users.changePassword(userId, await this.hasher.hash(newPassword), sessionId);
  }
}

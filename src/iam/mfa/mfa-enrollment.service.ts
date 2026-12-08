import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { type UserMfaRow, type UserRow, userMfa, userRecoveryCodes } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { PRODUCT_NAME } from '../../platform/branding/product';
import { NotificationService } from '../../platform/notifications/notification.service';
import { PasswordHasher } from '../passwords/password-hasher';
import { SessionsService } from '../sessions/sessions.service';
import { base32Encode, groupsOfFour } from './base32';
import type { AccountSecurityEvent, AccountSecurityPayload } from './mfa-notifications';
import { qrCodeSvgDataUrl } from './qr-code';
import { generateRecoveryCodes, normalizeRecoveryCode } from './recovery-codes';
import { SecretBox } from './secret-box';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp';

/** A setup must be confirmed within 15 minutes of its start (OPS-05). */
export const MFA_SETUP_TTL_MS = 15 * 60 * 1000;
/** Wrong codes on one setup before it must start again. */
export const MFA_SETUP_MAX_ATTEMPTS = 5;

export interface MfaSetup {
  /** The base32 key in groups of four, for typing into an app. */
  readonly secret: string;
  readonly otpauthUri: string;
  /** `data:image/svg+xml;base64,…` */
  readonly qrCodeSvg: string;
  readonly expiresAt: Date;
}

/** Who reset a user's 2FA: a Group Super Admin, or the CLI on the server. */
export type MfaResetActor =
  | { readonly type: 'user'; readonly userId: string }
  | { readonly type: 'cli' };

function setupNotStarted(): ProblemException {
  return conflictProblem(
    'MFA_SETUP_NOT_STARTED',
    'Start the setup again: it expired, had too many wrong codes, or was never started.',
  );
}

function alreadyEnabled(): ProblemException {
  return conflictProblem('MFA_ALREADY_ENABLED', 'Two-step verification is already on.');
}

function notEnabled(): ProblemException {
  return conflictProblem('MFA_NOT_ENABLED', 'Two-step verification is not on.');
}

/**
 * Turning 2FA on and off, recovery code sets, and resets (OPS-05, ADR 0016). Group-scoped tables:
 * no database context needed. Every change is audited and sends `account.security`. Callers check
 * the recent sign-in rule and the permissions first.
 */
@Injectable()
export class MfaEnrollmentService {
  constructor(
    private readonly db: DbContext,
    private readonly box: SecretBox,
    private readonly hasher: PasswordHasher,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
    private readonly sessions: SessionsService,
  ) {}

  /** The user's 2FA row, pending or active. */
  async rowOf(userId: string): Promise<UserMfaRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(userMfa)
      .where(eq(userMfa.userId, userId))
      .limit(1);
    return row;
  }

  /**
   * Starts (or restarts) a setup with a new secret: `pending` for 15 minutes. `409
   * MFA_ALREADY_ENABLED` while 2FA is active. The secret is returned once, here, and stored only
   * sealed. Nothing is audited until the setup is confirmed.
   */
  async startSetup(user: Pick<UserRow, 'id' | 'email'>, now: Date = new Date()): Promise<MfaSetup> {
    return this.db.transaction(async (tx) => {
      const existing = await this.lock(tx, user.id);
      if (existing?.status === 'active') {
        throw alreadyEnabled();
      }
      const secret = generateTotpSecret();
      const { sealed, keyId } = this.box.seal(secret, user.id);
      const expiresAt = new Date(now.getTime() + MFA_SETUP_TTL_MS);
      const values = {
        status: 'pending' as const,
        secretEncrypted: sealed,
        keyId,
        pendingExpiresAt: expiresAt,
        confirmAttempts: 0,
        lastUsedStep: null,
        enabledAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx
        .insert(userMfa)
        .values({ userId: user.id, ...values })
        .onConflictDoUpdate({ target: userMfa.userId, set: values });
      const uri = otpauthUri({ issuer: PRODUCT_NAME, account: user.email, secret });
      const setup = {
        secret: groupsOfFour(base32Encode(secret)),
        otpauthUri: uri,
        qrCodeSvg: qrCodeSvgDataUrl(uri),
        expiresAt,
      };
      secret.fill(0);
      return setup;
    });
  }

  /**
   * Confirms a pending setup with a code of the new secret: 2FA becomes active, ten new recovery
   * codes replace any earlier set and are returned once, the current session counts as verified
   * (`setup`), every other session is revoked (`mfa_enabled`), and the user is notified.
   *
   * - `409 MFA_ALREADY_ENABLED` while active;
   * - `409 MFA_SETUP_NOT_STARTED` without a pending setup, after 15 minutes, or at the fifth wrong
   *   code (the setup is then dropped and starts again with a new secret);
   * - `422 MFA_CODE_INVALID` for a wrong code before that.
   */
  async confirmSetup(
    userId: string,
    sessionId: string,
    code: string,
    now: Date = new Date(),
  ): Promise<string[]> {
    const outcome = await this.db.transaction(async (tx) => {
      const row = await this.lock(tx, userId);
      if (row?.status === 'active') {
        throw alreadyEnabled();
      }
      if (
        row === undefined ||
        row.pendingExpiresAt === null ||
        row.pendingExpiresAt <= now ||
        row.confirmAttempts >= MFA_SETUP_MAX_ATTEMPTS
      ) {
        throw setupNotStarted();
      }
      const secret = this.box.open(row.secretEncrypted, row.keyId, userId);
      const step = verifyTotp(secret, code, now, null);
      secret.fill(0);
      if (step === null) {
        const attempts = row.confirmAttempts + 1;
        if (attempts >= MFA_SETUP_MAX_ATTEMPTS) {
          await tx.delete(userMfa).where(eq(userMfa.userId, userId));
          return { kind: 'used_up' as const };
        }
        await tx
          .update(userMfa)
          .set({ confirmAttempts: attempts, updatedAt: now })
          .where(eq(userMfa.userId, userId));
        return { kind: 'wrong' as const, attemptsLeft: MFA_SETUP_MAX_ATTEMPTS - attempts };
      }

      await tx
        .update(userMfa)
        .set({
          status: 'active',
          pendingExpiresAt: null,
          confirmAttempts: 0,
          lastUsedStep: step,
          enabledAt: now,
          updatedAt: now,
        })
        .where(eq(userMfa.userId, userId));
      const codes = await this.replaceRecoveryCodes(tx, userId, now);
      await this.sessions.markMfaVerified(sessionId, 'setup', now);
      const revokedSessions = await this.sessions.revokeAllForUserAudited(
        userId,
        'mfa_enabled',
        now,
        sessionId,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'mfa_enable',
        companyId: null,
        metadata: { revokedSessions },
      });
      await this.notify(userId, 'mfa_enabled');
      return { kind: 'enabled' as const, codes };
    });
    switch (outcome.kind) {
      case 'used_up':
        throw setupNotStarted();
      case 'wrong':
        throw new ProblemException({
          status: 422,
          code: 'MFA_CODE_INVALID',
          detail: 'The code is incorrect. Check the time on your phone and try the newest code.',
          errors: [{ path: 'code', code: 'MFA_CODE_INVALID', message: 'The code is incorrect' }],
          extensions: { attemptsLeft: outcome.attemptsLeft },
        });
      case 'enabled':
        return outcome.codes;
    }
  }

  /**
   * Replaces the recovery codes with ten new ones (the old ones stop working), returned once.
   * `409 MFA_NOT_ENABLED` without active 2FA.
   */
  async regenerateRecoveryCodes(userId: string, now: Date = new Date()): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, userId);
      if (row?.status !== 'active') {
        throw notEnabled();
      }
      const codes = await this.replaceRecoveryCodes(tx, userId, now);
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'mfa_recovery_codes_regenerate',
        companyId: null,
      });
      await this.notify(userId, 'recovery_codes_regenerated');
      return codes;
    });
  }

  /**
   * Turns the user's own 2FA off: deletes the secret and the recovery codes. Sessions stay.
   * `409 MFA_NOT_ENABLED` without active 2FA, `409 MFA_REQUIRED_FOR_ROLE` when a role requires it
   * and enforcement is on (the caller says so).
   */
  async disable(userId: string, requiredForRole: boolean): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await this.lock(tx, userId);
      if (row?.status !== 'active') {
        throw notEnabled();
      }
      if (requiredForRole) {
        throw conflictProblem(
          'MFA_REQUIRED_FOR_ROLE',
          'Your role requires two-step verification, so it cannot be turned off.',
        );
      }
      await this.deleteFactors(tx, userId);
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'mfa_disable',
        companyId: null,
      });
      await this.notify(userId, 'mfa_disabled');
    });
  }

  /**
   * Resets another user's active 2FA (a Group Super Admin with `iam.user_mfa.reset`, or the CLI):
   * deletes the secret and the recovery codes, revokes every session of the user (`mfa_reset`),
   * audits `user · mfa_reset` with the reason, and notifies the user. A user whose roles require 2FA
   * sets it up again at the next sign-in.
   *
   * - `422 CANNOT_RESET_OWN_MFA` for the actor's own account (the CLI has no such limit);
   * - `409 MFA_NOT_ENABLED` without active 2FA.
   */
  async reset(
    targetUserId: string,
    reason: string,
    actor: MfaResetActor,
    now: Date = new Date(),
  ): Promise<{ revokedSessions: number }> {
    if (actor.type === 'user' && actor.userId === targetUserId) {
      throw new ProblemException({
        status: 422,
        code: 'CANNOT_RESET_OWN_MFA',
        detail: 'You cannot reset your own two-step verification. Use a recovery code instead.',
      });
    }
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, targetUserId);
      if (row?.status !== 'active') {
        throw notEnabled();
      }
      await this.deleteFactors(tx, targetUserId);
      const revokedSessions = await this.sessions.revokeAllForUserAudited(
        targetUserId,
        'mfa_reset',
        now,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: targetUserId,
        action: 'mfa_reset',
        companyId: null,
        metadata: { reason, revokedSessions },
      });
      await this.notify(targetUserId, 'mfa_reset');
      return { revokedSessions };
    });
  }

  /** Locks the user's 2FA row (if any) for the rest of the transaction. */
  private async lock(tx: Transaction, userId: string): Promise<UserMfaRow | undefined> {
    const [row] = await tx.select().from(userMfa).where(eq(userMfa.userId, userId)).for('update');
    return row;
  }

  private async deleteFactors(tx: Transaction, userId: string): Promise<void> {
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.delete(userMfa).where(eq(userMfa.userId, userId));
  }

  /** Deletes the user's earlier codes and stores ten new hashes. Returns the codes, shown once. */
  private async replaceRecoveryCodes(
    tx: Transaction,
    userId: string,
    now: Date,
  ): Promise<string[]> {
    const codes = generateRecoveryCodes();
    const hashes = await Promise.all(
      codes.map((code) => this.hasher.hash(normalizeRecoveryCode(code) ?? code)),
    );
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx
      .insert(userRecoveryCodes)
      .values(hashes.map((codeHash) => ({ userId, codeHash, createdAt: now })));
    return codes;
  }

  private async notify(userId: string, event: AccountSecurityEvent): Promise<void> {
    const payload: AccountSecurityPayload = { event };
    await this.notifications.notify({
      userId,
      companyId: null,
      type: 'account.security',
      payload,
    });
  }
}

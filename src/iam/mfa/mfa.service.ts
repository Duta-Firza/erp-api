import { Injectable } from '@nestjs/common';
import { and, asc, count, eq, isNull, lt, or } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { type UserMfaRow, userMfa, userRecoveryCodes } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { PasswordHasher } from '../passwords/password-hasher';
import { base32Decode } from './base32';
import { normalizeRecoveryCode } from './recovery-codes';
import { SecretBox } from './secret-box';
import { totp, verifyTotp } from './totp';

/**
 * The published development TOTP secret of the seeded admins (OPS-05): the bytes of
 * `bilo-dev-totp-secret` in base32. `db:seed` and `mfa:code` refuse to run in production.
 */
export const DEVELOPMENT_TOTP_SECRET = 'MJUWY3ZNMRSXMLLUN52HALLTMVRXEZLU';

/**
 * The second factors of a user with 2FA (OPS-05, ADR 0016): the TOTP check with replay protection,
 * and single-use recovery codes. Group-scoped tables: no database context needed.
 */
@Injectable()
export class MfaService {
  constructor(
    private readonly db: DbContext,
    private readonly box: SecretBox,
    private readonly hasher: PasswordHasher,
    private readonly audit: AuditService,
  ) {}

  /** The user's active 2FA, if any (a pending setup does not count). */
  async activeOf(userId: string): Promise<UserMfaRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(userMfa)
      .where(and(eq(userMfa.userId, userId), eq(userMfa.status, 'active')))
      .limit(1);
    return row;
  }

  async isEnabled(userId: string): Promise<boolean> {
    return (await this.activeOf(userId)) !== undefined;
  }

  /**
   * Checks a TOTP code of a user with active 2FA. The accepted step is stored with a conditional
   * update, so a code is accepted at most once, also by two parallel requests.
   */
  async verifyTotpCode(userId: string, code: string, now: Date = new Date()): Promise<boolean> {
    const row = await this.activeOf(userId);
    if (row === undefined) {
      return false;
    }
    const secret = this.box.open(row.secretEncrypted, row.keyId, userId);
    const step = verifyTotp(secret, code, now, row.lastUsedStep);
    secret.fill(0);
    if (step === null) {
      return false;
    }
    const updated = await this.db.executor
      .update(userMfa)
      .set({ lastUsedStep: step, updatedAt: now })
      .where(
        and(
          eq(userMfa.userId, userId),
          eq(userMfa.status, 'active'),
          or(isNull(userMfa.lastUsedStep), lt(userMfa.lastUsedStep, step)),
        ),
      )
      .returning({ userId: userMfa.userId });
    return updated.length > 0;
  }

  /**
   * Uses one of the user's unused recovery codes: compares the normalized input with each unused
   * hash (at most 10 argon2 checks) and marks the match used, atomically. Returns whether a code
   * was used and how many are left.
   */
  async useRecoveryCode(
    userId: string,
    input: string,
    now: Date = new Date(),
  ): Promise<{ used: boolean; remaining: number }> {
    const normalized = normalizeRecoveryCode(input);
    if (normalized === null) {
      return { used: false, remaining: await this.recoveryCodesRemaining(userId) };
    }
    const unused = await this.db.executor
      .select({ id: userRecoveryCodes.id, codeHash: userRecoveryCodes.codeHash })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)))
      .orderBy(asc(userRecoveryCodes.id));
    for (const row of unused) {
      if (await this.hasher.verify(row.codeHash, normalized)) {
        const marked = await this.db.executor
          .update(userRecoveryCodes)
          .set({ usedAt: now })
          .where(and(eq(userRecoveryCodes.id, row.id), isNull(userRecoveryCodes.usedAt)))
          .returning({ id: userRecoveryCodes.id });
        return {
          used: marked.length > 0,
          remaining: await this.recoveryCodesRemaining(userId),
        };
      }
    }
    return { used: false, remaining: unused.length };
  }

  /**
   * Development only (`db:seed`): gives a user active 2FA with the published development secret,
   * unless they already have it. Audited as `user · mfa_enable` with `via: seed`. Returns whether
   * it was enabled now.
   */
  async enableDevelopmentSecret(userId: string, now: Date = new Date()): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ status: userMfa.status })
        .from(userMfa)
        .where(eq(userMfa.userId, userId))
        .for('update');
      if (existing?.status === 'active') {
        return false;
      }
      const { sealed, keyId } = this.box.seal(base32Decode(DEVELOPMENT_TOTP_SECRET), userId);
      const values = {
        status: 'active' as const,
        secretEncrypted: sealed,
        keyId,
        pendingExpiresAt: null,
        confirmAttempts: 0,
        lastUsedStep: null,
        enabledAt: now,
        updatedAt: now,
      };
      await tx
        .insert(userMfa)
        .values({ userId, ...values })
        .onConflictDoUpdate({ target: userMfa.userId, set: values });
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'mfa_enable',
        companyId: null,
        metadata: { via: 'seed' },
      });
      return true;
    });
  }

  /**
   * Development only (`mfa:code`): the current TOTP code of a user with active 2FA, or `null`.
   * The caller refuses to run in production.
   */
  async currentCode(userId: string, now: Date = new Date()): Promise<string | null> {
    const row = await this.activeOf(userId);
    if (row === undefined) {
      return null;
    }
    const secret = this.box.open(row.secretEncrypted, row.keyId, userId);
    const code = totp(secret, now);
    secret.fill(0);
    return code;
  }

  /** Unused recovery codes of the user. */
  async recoveryCodesRemaining(userId: string): Promise<number> {
    const [row] = await this.db.executor
      .select({ value: count() })
      .from(userRecoveryCodes)
      .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)));
    return row?.value ?? 0;
  }
}

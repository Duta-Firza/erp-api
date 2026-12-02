import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { type UserTokenPurpose, type UserTokenRow, userTokens } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../sessions/session-token';

/** How long a password reset link works (IAM-02). */
export const PASSWORD_RESET_TOKEN_TTL_MS = 30 * 60_000;
/** How long an invitation's activation link works (IAM-03). */
export const ACTIVATION_TOKEN_TTL_MS = 7 * 24 * 3600_000;
/** Tokens used, revoked or expired this long ago are deleted by the daily `iam.tokens.purge`. */
export const TOKEN_PURGE_AFTER_MS = 30 * 24 * 3600_000;

/** Why a token cannot be used. Callers answer `422 TOKEN_INVALID` for every one of them. */
export type TokenRejection = 'unknown' | 'wrong_purpose' | 'used' | 'revoked' | 'expired';

export type TokenLookup =
  | { readonly usable: true; readonly row: UserTokenRow }
  | {
      readonly usable: false;
      readonly rejection: TokenRejection;
      /** The row, when the token exists. */
      readonly row: UserTokenRow | undefined;
    };

/**
 * Account tokens (`user_tokens`, IAM-02 and IAM-03): random 256-bit values sent only by email,
 * stored as SHA-256 hashes, single use. Group-scoped; every method joins the active transaction.
 */
@Injectable()
export class UserTokensService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
  ) {}

  /**
   * Issues a token and revokes the user's earlier unused tokens of the same purpose. Returns the raw
   * token (for the email only: never store or log it) and its row.
   */
  async issue(
    userId: string,
    purpose: UserTokenPurpose,
    options: { ttlMs: number; ip: string | null; now?: Date },
  ): Promise<{ token: string; row: UserTokenRow }> {
    const now = options.now ?? new Date();
    return this.db.transaction(async (tx) => {
      await this.revokeUnused(userId, [purpose], now);
      const token = generateSessionToken();
      const [row] = await tx
        .insert(userTokens)
        .values({
          userId,
          purpose,
          tokenHash: hashSessionToken(token),
          expiresAt: new Date(now.getTime() + options.ttlMs),
          createdIp: options.ip,
          createdAt: now,
        })
        .returning();
      if (row === undefined) {
        throw new Error('insert into user_tokens returned nothing');
      }
      return { token, row };
    });
  }

  /**
   * The token's row, locked for the rest of the transaction, if it can still be used for `purpose`;
   * otherwise why not. Malformed tokens are never looked up.
   */
  async findUsable(
    token: string,
    purpose: UserTokenPurpose,
    now: Date = new Date(),
  ): Promise<TokenLookup> {
    if (!isWellFormedSessionToken(token)) {
      return { usable: false, rejection: 'unknown', row: undefined };
    }
    const tx = this.db.requireTransaction();
    const [row] = await tx
      .select()
      .from(userTokens)
      .where(eq(userTokens.tokenHash, hashSessionToken(token)))
      .for('update');
    if (row === undefined) {
      return { usable: false, rejection: 'unknown', row: undefined };
    }
    const rejection = rejectionOf(row, purpose, now);
    return rejection === null ? { usable: true, row } : { usable: false, rejection, row };
  }

  /** Marks a token used. False when it was used or revoked meanwhile. */
  async consume(id: string, now: Date = new Date()): Promise<boolean> {
    const used = await this.db.executor
      .update(userTokens)
      .set({ usedAt: now })
      .where(and(eq(userTokens.id, id), isNull(userTokens.usedAt), isNull(userTokens.revokedAt)))
      .returning({ id: userTokens.id });
    return used.length > 0;
  }

  /** Revokes one unused token. False when it was already used or revoked. */
  async revoke(id: string, now: Date = new Date()): Promise<boolean> {
    const revoked = await this.db.executor
      .update(userTokens)
      .set({ revokedAt: now })
      .where(and(eq(userTokens.id, id), isNull(userTokens.usedAt), isNull(userTokens.revokedAt)))
      .returning({ id: userTokens.id });
    return revoked.length > 0;
  }

  /**
   * Daily job `iam.tokens.purge`: deletes tokens used, revoked or expired more than 30 days ago
   * (their invitations keep the history, with `activation_token_id` set to null) and audits the
   * count. Needs a job context (`actor_type = 'system'`).
   */
  async purgeEnded(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - TOKEN_PURGE_AFTER_MS);
    return this.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(userTokens)
        .where(
          or(
            lt(userTokens.usedAt, cutoff),
            lt(userTokens.revokedAt, cutoff),
            lt(userTokens.expiresAt, cutoff),
          ),
        )
        .returning({ id: userTokens.id });
      if (deleted.length > 0) {
        await this.audit.record({
          entityType: 'user_token',
          action: 'purge',
          metadata: { deleted: deleted.length, cutoff: cutoff.toISOString() },
        });
      }
      return deleted.length;
    });
  }

  /** Revokes every unused token of these purposes for the user, and returns how many. */
  async revokeUnused(
    userId: string,
    purposes: readonly UserTokenPurpose[],
    now: Date = new Date(),
  ): Promise<number> {
    const revoked = await this.db.executor
      .update(userTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(userTokens.userId, userId),
          inArray(userTokens.purpose, [...purposes]),
          isNull(userTokens.usedAt),
          isNull(userTokens.revokedAt),
        ),
      )
      .returning({ id: userTokens.id });
    return revoked.length;
  }
}

/** Why a token row cannot be used for `purpose` at `now`, or `null` when it can. */
export function rejectionOf(
  row: Pick<UserTokenRow, 'purpose' | 'usedAt' | 'revokedAt' | 'expiresAt'>,
  purpose: UserTokenPurpose,
  now: Date,
): TokenRejection | null {
  if (row.purpose !== purpose) {
    return 'wrong_purpose';
  }
  if (row.usedAt !== null) {
    return 'used';
  }
  if (row.revokedAt !== null) {
    return 'revoked';
  }
  return row.expiresAt.getTime() <= now.getTime() ? 'expired' : null;
}

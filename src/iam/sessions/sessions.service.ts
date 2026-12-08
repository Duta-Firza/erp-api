import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, lt, ne, or } from 'drizzle-orm';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { DbContext } from '../../db/db-context';
import {
  type SessionMfaMethod,
  type SessionRevokedReason,
  type SessionRow,
  sessions,
  userMfa,
  users,
} from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import {
  initialSessionTimes,
  isSessionExpired,
  type SessionLifetime,
  sessionLifetime,
  slideSession,
} from './session-expiry';
import { generateSessionToken, hashSessionToken, isWellFormedSessionToken } from './session-token';

/** Sessions ended this long ago are deleted by the daily purge job. */
export const SESSION_PURGE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** Pending 2FA setups older than this are deleted by the daily purge job (OPS-05). */
export const PENDING_MFA_PURGE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface AuthenticatedSession {
  readonly sessionId: string;
  readonly userId: string;
  /** When the session signed in (the recent sign-in rule of OPS-05). */
  readonly createdAt: Date;
  /** Whether the user has active 2FA (OPS-05). */
  readonly mfaEnabled: boolean;
}

/** Creates, checks, slides, revokes and purges sessions (IAM-01, ADR 0005). Group-scoped. */
@Injectable()
export class SessionsService {
  private readonly lifetime: SessionLifetime;

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    @Inject(APP_ENV) env: AppEnv,
  ) {
    this.lifetime = sessionLifetime(env);
  }

  /** Cookie `Max-Age`: the maximum session lifetime. The server enforces the idle timeout. */
  get cookieMaxAgeSeconds(): number {
    return Math.floor(this.lifetime.maxMs / 1000);
  }

  /**
   * Always a new session and a new token (no fixation). `mfa` records the second factor it passed
   * (OPS-05). Joins the active transaction.
   */
  async create(
    userId: string,
    client: { ip: string | null; userAgent: string | null },
    now: Date = new Date(),
    mfa?: { method: SessionMfaMethod; verifiedAt: Date },
  ): Promise<{ session: SessionRow; token: string }> {
    const token = generateSessionToken();
    const [session] = await this.db.executor
      .insert(sessions)
      .values({
        userId,
        tokenHash: hashSessionToken(token),
        ip: client.ip,
        userAgent: client.userAgent,
        ...initialSessionTimes(now, this.lifetime),
        ...(mfa === undefined ? {} : { mfaVerifiedAt: mfa.verifiedAt, mfaMethod: mfa.method }),
      })
      .returning();
    if (session === undefined) {
      throw new Error('insert into sessions returned nothing');
    }
    return { session, token };
  }

  /**
   * Resolves a cookie token to an active session of an active user, or `null` when the token is
   * unknown, revoked or expired, or the user is disabled. Slides the expiry, writing at most once
   * per five minutes per session.
   */
  async authenticate(token: string, now: Date = new Date()): Promise<AuthenticatedSession | null> {
    if (!isWellFormedSessionToken(token)) {
      return null;
    }
    const [row] = await this.db.executor
      .select({
        id: sessions.id,
        userId: sessions.userId,
        lastSeenAt: sessions.lastSeenAt,
        expiresAt: sessions.expiresAt,
        absoluteExpiresAt: sessions.absoluteExpiresAt,
        revokedAt: sessions.revokedAt,
        createdAt: sessions.createdAt,
        userStatus: users.status,
        mfaStatus: userMfa.status,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(userMfa, eq(userMfa.userId, sessions.userId))
      .where(eq(sessions.tokenHash, hashSessionToken(token)))
      .limit(1);
    if (
      row === undefined ||
      row.revokedAt !== null ||
      row.userStatus !== 'active' ||
      isSessionExpired(row, now)
    ) {
      return null;
    }
    const slid = slideSession(row, now, this.lifetime);
    if (slid !== null) {
      await this.db.executor
        .update(sessions)
        .set(slid)
        .where(and(eq(sessions.id, row.id), isNull(sessions.revokedAt)));
    }
    return {
      sessionId: row.id,
      userId: row.userId,
      createdAt: row.createdAt,
      mfaEnabled: row.mfaStatus === 'active',
    };
  }

  /** When a session signed in, or `undefined` for an unknown one (the recent sign-in rule). */
  async createdAtOf(sessionId: string): Promise<Date | undefined> {
    const [row] = await this.db.executor
      .select({ createdAt: sessions.createdAt })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    return row?.createdAt;
  }

  /** Revokes one session. Joins the active transaction. */
  async revoke(
    sessionId: string,
    reason: SessionRevokedReason,
    now: Date = new Date(),
  ): Promise<boolean> {
    const revoked = await this.db.executor
      .update(sessions)
      .set({ revokedAt: now, revokedReason: reason })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });
    return revoked.length > 0;
  }

  /**
   * Revokes every active session of a user, except `keepSessionId` when given, and audits
   * `session · revoke` for each with the reason (OPS-05: turning 2FA on, an admin reset). Returns
   * how many. Joins the active transaction.
   */
  async revokeAllForUserAudited(
    userId: string,
    reason: SessionRevokedReason,
    now: Date = new Date(),
    keepSessionId?: string,
  ): Promise<number> {
    const revoked = await this.db.executor
      .update(sessions)
      .set({ revokedAt: now, revokedReason: reason })
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          keepSessionId === undefined ? undefined : ne(sessions.id, keepSessionId),
        ),
      )
      .returning({ id: sessions.id });
    for (const row of revoked) {
      await this.audit.record({
        entityType: 'session',
        entityId: row.id,
        action: 'revoke',
        companyId: null,
        metadata: { reason },
      });
    }
    return revoked.length;
  }

  /**
   * Marks a session as having passed a second factor (OPS-05: the confirmation code of a setup
   * made in it). Joins the active transaction.
   */
  async markMfaVerified(sessionId: string, method: SessionMfaMethod, now: Date): Promise<void> {
    await this.db.executor
      .update(sessions)
      .set({ mfaVerifiedAt: now, mfaMethod: method })
      .where(eq(sessions.id, sessionId));
  }

  /**
   * Revokes every active session of a user, except `keepSessionId` when given, and returns how
   * many. Joins the active transaction.
   */
  async revokeAllForUser(
    userId: string,
    reason: SessionRevokedReason,
    now: Date = new Date(),
    keepSessionId?: string,
  ): Promise<number> {
    const revoked = await this.db.executor
      .update(sessions)
      .set({ revokedAt: now, revokedReason: reason })
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          keepSessionId === undefined ? undefined : ne(sessions.id, keepSessionId),
        ),
      )
      .returning({ id: sessions.id });
    return revoked.length;
  }

  /**
   * The user's active sessions (IAM-04): not revoked and not expired, most recently used first.
   * Purged sessions are gone.
   */
  async activeOf(userId: string, now: Date = new Date()): Promise<SessionRow[]> {
    return this.db.executor
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, now),
          gt(sessions.absoluteExpiresAt, now),
        ),
      )
      .orderBy(desc(sessions.lastSeenAt), desc(sessions.id));
  }

  /**
   * Signs out one of the user's own other sessions (`revoked_by_user`) and audits
   * `session · revoke`. `422 CURRENT_SESSION` for the current one (sign out instead); `404` for an
   * unknown, revoked or expired session, or one of another user.
   */
  async revokeOwn(userId: string, sessionId: string, currentSessionId: string): Promise<void> {
    if (sessionId === currentSessionId) {
      throw new ProblemException({
        status: 422,
        code: 'CURRENT_SESSION',
        detail: 'This is the session you are using. Sign out instead.',
      });
    }
    await this.db.transaction(async (tx) => {
      const now = new Date();
      const revoked = await tx
        .update(sessions)
        .set({ revokedAt: now, revokedReason: 'revoked_by_user' })
        .where(
          and(
            eq(sessions.id, sessionId),
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, now),
            gt(sessions.absoluteExpiresAt, now),
          ),
        )
        .returning({ id: sessions.id });
      if (revoked.length === 0) {
        throw notFoundProblem('No such active session of yours.');
      }
      await this.audit.record({
        entityType: 'session',
        entityId: sessionId,
        action: 'revoke',
        companyId: null,
        metadata: { reason: 'revoked_by_user' },
      });
    });
  }

  /**
   * Signs out every other session of the user (`revoked_by_user`), auditing `session · revoke` for
   * each. Returns how many.
   */
  async revokeOthers(userId: string, currentSessionId: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      const revoked = await tx
        .update(sessions)
        .set({ revokedAt: new Date(), revokedReason: 'revoked_by_user' })
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            ne(sessions.id, currentSessionId),
          ),
        )
        .returning({ id: sessions.id });
      for (const row of revoked) {
        await this.audit.record({
          entityType: 'session',
          entityId: row.id,
          action: 'revoke',
          companyId: null,
          metadata: { reason: 'revoked_by_user', allOthers: true },
        });
      }
      return revoked.length;
    });
  }

  /**
   * Daily job `iam.sessions.purge`: deletes sessions whose absolute expiry or revocation is more than
   * 30 days in the past, and audits the count. It also deletes 2FA setups left pending for more than
   * a day (OPS-05), audited as `user_mfa · purge`. Needs a job context (`actor_type = 'system'`).
   */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - SESSION_PURGE_AFTER_MS);
    const pendingCutoff = new Date(now.getTime() - PENDING_MFA_PURGE_AFTER_MS);
    return this.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(sessions)
        .where(or(lt(sessions.absoluteExpiresAt, cutoff), lt(sessions.revokedAt, cutoff)))
        .returning({ id: sessions.id });
      if (deleted.length > 0) {
        await this.audit.record({
          entityType: 'session',
          action: 'purge',
          metadata: { deleted: deleted.length, cutoff: cutoff.toISOString() },
        });
      }
      const pending = await tx
        .delete(userMfa)
        .where(and(eq(userMfa.status, 'pending'), lt(userMfa.createdAt, pendingCutoff)))
        .returning({ userId: userMfa.userId });
      if (pending.length > 0) {
        await this.audit.record({
          entityType: 'user_mfa',
          action: 'purge',
          metadata: { deleted: pending.length, cutoff: pendingCutoff.toISOString() },
        });
      }
      return deleted.length;
    });
  }
}

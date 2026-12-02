import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, ne, or } from 'drizzle-orm';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { DbContext } from '../../db/db-context';
import { type SessionRevokedReason, type SessionRow, sessions, users } from '../../db/schema';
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

export interface AuthenticatedSession {
  readonly sessionId: string;
  readonly userId: string;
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

  /** Always a new session and a new token (no fixation). Joins the active transaction. */
  async create(
    userId: string,
    client: { ip: string | null; userAgent: string | null },
    now: Date = new Date(),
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
        userStatus: users.status,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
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
    return { sessionId: row.id, userId: row.userId };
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
   * Daily job `iam.sessions.purge`: deletes sessions whose absolute expiry or revocation is more than
   * 30 days in the past, and audits the count. Needs a job context (`actor_type = 'system'`).
   */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - SESSION_PURGE_AFTER_MS);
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
      return deleted.length;
    });
  }
}

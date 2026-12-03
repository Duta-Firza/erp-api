import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { ProblemException } from '../../../common/problem/problem.exception';
import { notFoundProblem } from '../../../common/problem/problems';
import { APP_ENV } from '../../../config/config.module';
import type { AppEnv } from '../../../config/env';
import { DbContext } from '../../../db/db-context';
import {
  type PushSubscriptionDevice,
  type PushSubscriptionRow,
  pushSubscriptions,
  sessions,
} from '../../../db/schema';
import { parseUserAgent } from '../../../iam/sessions/user-agent';
import { AuditService } from '../../audit/audit.service';
import { isAllowedPushEndpoint } from './endpoint-allowlist';
import { PUSH_SENDER, type PushSender, vapidKeyId } from './push-sender';

/** A user keeps at most this many subscriptions; an eleventh removes the oldest (PLT-04). */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;

/** Why the system removed a subscription (audit `metadata.reason`). */
export type SubscriptionRemovalReason = 'gone' | 'session_ended' | 'key_changed' | 'limit';

export interface SubscriptionInput {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export function pushDisabled(): ProblemException {
  return new ProblemException({
    status: 409,
    code: 'PUSH_DISABLED',
    detail: 'Push notifications are not available on this server.',
  });
}

/**
 * Web Push subscriptions (PLT-04): one per browser profile, stored by endpoint for the session
 * that registered it. Group-scoped rows (no RLS), so every method filters by user.
 */
@Injectable()
export class PushSubscriptionsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    @Inject(PUSH_SENDER) private readonly sender: PushSender,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  config(): { enabled: boolean; vapidPublicKey: string | null } {
    return { enabled: this.sender.enabled, vapidPublicKey: this.sender.vapidPublicKey };
  }

  /**
   * Stores the subscription for the session. An endpoint registered before (by anyone) moves to
   * this user and session. Returns the row ID.
   */
  async upsert(
    userId: string,
    sessionId: string,
    userAgent: string | null,
    input: SubscriptionInput,
  ): Promise<string> {
    const publicKey = this.sender.vapidPublicKey;
    if (!this.sender.enabled || publicKey === null) {
      throw pushDisabled();
    }
    if (!isAllowedPushEndpoint(input.endpoint, this.env.WEB_PUSH_ALLOWED_HOSTS ?? [])) {
      throw new ProblemException({
        status: 422,
        code: 'PUSH_ENDPOINT_NOT_ALLOWED',
        detail: 'This push service is not allowed.',
        errors: [
          { path: 'endpoint', code: 'PUSH_ENDPOINT_NOT_ALLOWED', message: 'Endpoint not allowed' },
        ],
      });
    }
    const parsed = parseUserAgent(userAgent);
    const device: PushSubscriptionDevice = { label: parsed.label, kind: parsed.kind };
    const keyId = vapidKeyId(publicKey);
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, input.endpoint))
        .for('update');
      let id: string;
      if (existing !== undefined) {
        id = existing.id;
        const unchanged =
          existing.userId === userId &&
          existing.sessionId === sessionId &&
          existing.p256dh === input.keys.p256dh &&
          existing.auth === input.keys.auth &&
          existing.vapidKeyId === keyId;
        if (unchanged) {
          return id;
        }
        await tx
          .update(pushSubscriptions)
          .set({
            userId,
            sessionId,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            vapidKeyId: keyId,
            device,
            createdAt: new Date(),
            lastSuccessAt: null,
            lastFailureAt: null,
            failureCount: 0,
          })
          .where(eq(pushSubscriptions.id, existing.id));
      } else {
        const [row] = await tx
          .insert(pushSubscriptions)
          .values({
            userId,
            sessionId,
            endpoint: input.endpoint,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            vapidKeyId: keyId,
            device,
          })
          .returning({ id: pushSubscriptions.id });
        if (row === undefined) {
          throw new Error('insert into push_subscriptions returned nothing');
        }
        id = row.id;
      }
      // The endpoint and keys are never audited.
      await this.audit.record({
        entityType: 'push_subscription',
        entityId: id,
        action: 'create',
        companyId: null,
        metadata: {
          device: device.label,
          ...(existing === undefined ? {} : { replaced: true, previousUserId: existing.userId }),
        },
      });
      const all = await tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId))
        .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id));
      for (const extra of all.slice(MAX_SUBSCRIPTIONS_PER_USER)) {
        await this.removeInTransaction(extra.id, 'limit');
      }
      return id;
    });
  }

  /** The user's subscriptions, newest first. */
  async listOwn(userId: string): Promise<PushSubscriptionRow[]> {
    return this.db.transaction((tx) =>
      tx
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId))
        .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id)),
    );
  }

  async findOwn(userId: string, id: string): Promise<PushSubscriptionRow> {
    const [row] = await this.db.transaction((tx) =>
      tx
        .select()
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId))),
    );
    if (row === undefined) {
      throw notFoundProblem('No such push subscription of yours.');
    }
    return row;
  }

  /** The user removes one of their own subscriptions ("Nonaktifkan di perangkat ini"). */
  async deleteOwn(userId: string, id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId)))
        .returning({ id: pushSubscriptions.id });
      if (deleted.length === 0) {
        throw notFoundProblem('No such push subscription of yours.');
      }
      await this.audit.record({
        entityType: 'push_subscription',
        entityId: id,
        action: 'delete',
        companyId: null,
        metadata: { reason: 'user' },
      });
    });
  }

  /** The system removes a subscription (gone, ended session, key changed, over the limit). */
  async removeBySystem(id: string, reason: SubscriptionRemovalReason): Promise<void> {
    await this.db.transaction(() => this.removeInTransaction(id, reason));
  }

  async find(id: string): Promise<PushSubscriptionRow | undefined> {
    const [row] = await this.db.transaction((tx) =>
      tx.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, id)),
    );
    return row;
  }

  /** The user's subscriptions, split by whether their session is still active. */
  async targetsOf(
    userId: string,
    now: Date = new Date(),
  ): Promise<{ active: PushSubscriptionRow[]; ended: PushSubscriptionRow[] }> {
    const rows = await this.db.transaction((tx) =>
      tx
        .select({ subscription: pushSubscriptions, active: activeSession(now) })
        .from(pushSubscriptions)
        .innerJoin(sessions, eq(sessions.id, pushSubscriptions.sessionId))
        .where(eq(pushSubscriptions.userId, userId))
        .orderBy(desc(pushSubscriptions.createdAt)),
    );
    return {
      active: rows.filter((row) => row.active).map((row) => row.subscription),
      ended: rows.filter((row) => !row.active).map((row) => row.subscription),
    };
  }

  /** Whether the subscription's session is still active. */
  async sessionActive(subscription: PushSubscriptionRow, now: Date = new Date()): Promise<boolean> {
    const [row] = await this.db.transaction((tx) =>
      tx
        .select({ active: activeSession(now) })
        .from(sessions)
        .where(eq(sessions.id, subscription.sessionId)),
    );
    return row?.active === true;
  }

  /** Every subscription whose session ended, for the daily cleanup. */
  async endedSessionIds(now: Date = new Date()): Promise<string[]> {
    const rows = await this.db.transaction((tx) =>
      tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .innerJoin(sessions, eq(sessions.id, pushSubscriptions.sessionId))
        .where(sql`not ${activeSession(now)}`),
    );
    return rows.map((row) => row.id);
  }

  async recordSuccess(id: string, now: Date = new Date()): Promise<void> {
    await this.db.transaction((tx) =>
      tx
        .update(pushSubscriptions)
        .set({ lastSuccessAt: now, failureCount: 0 })
        .where(eq(pushSubscriptions.id, id)),
    );
  }

  async recordFailure(id: string, now: Date = new Date()): Promise<void> {
    await this.db.transaction((tx) =>
      tx
        .update(pushSubscriptions)
        .set({ lastFailureAt: now, failureCount: sql`${pushSubscriptions.failureCount} + 1` })
        .where(eq(pushSubscriptions.id, id)),
    );
  }

  private async removeInTransaction(id: string, reason: SubscriptionRemovalReason): Promise<void> {
    const deleted = await this.db
      .requireTransaction()
      .delete(pushSubscriptions)
      .where(eq(pushSubscriptions.id, id))
      .returning({ id: pushSubscriptions.id, userId: pushSubscriptions.userId });
    const row = deleted[0];
    if (row === undefined) {
      return;
    }
    await this.audit.record({
      entityType: 'push_subscription',
      entityId: id,
      action: 'delete',
      companyId: null,
      asSystem: true,
      metadata: { reason, userId: row.userId },
    });
  }
}

/** The session is not revoked and not expired. */
function activeSession(now: Date) {
  return sql<boolean>`(${sessions.revokedAt} is null and ${sessions.expiresAt} > ${now.toISOString()}::timestamptz)`;
}

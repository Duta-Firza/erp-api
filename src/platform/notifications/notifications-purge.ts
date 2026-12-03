import { Injectable, Logger } from '@nestjs/common';
import { lt } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { notifications } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { PushSubscriptionsService } from './push/push-subscriptions.service';

/** Notifications are deleted this many days after they were created, read or not (PLT-04). */
export const NOTIFICATION_RETENTION_DAYS = 180;

const DAY_MS = 24 * 3600 * 1000;

/**
 * The daily `notifications.purge` (03:30 WIB): deletes notifications older than 180 days in the
 * group context (the only context the `group_purge` policy allows), audited once per run, and
 * removes push subscriptions whose session has ended.
 */
@Injectable()
export class NotificationsPurge {
  private readonly logger = new Logger(NotificationsPurge.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly subscriptions: PushSubscriptionsService,
  ) {}

  async run(now: Date = new Date()): Promise<{ purged: number; subscriptionsRemoved: number }> {
    const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS);
    const purged = await this.db.withGroupScope(async (tx) => {
      const deleted = await tx
        .delete(notifications)
        .where(lt(notifications.createdAt, cutoff))
        .returning({ id: notifications.id });
      if (deleted.length > 0) {
        await this.audit.record({
          entityType: 'notification',
          action: 'purge',
          companyId: null,
          metadata: { count: deleted.length, before: cutoff.toISOString() },
        });
      }
      return deleted.length;
    });
    const ended = await this.subscriptions.endedSessionIds(now);
    for (const id of ended) {
      await this.subscriptions.removeBySystem(id, 'session_ended');
    }
    if (purged + ended.length > 0) {
      this.logger.log(`Purged ${purged} notifications and ${ended.length} push subscriptions`);
    }
    return { purged, subscriptionsRemoved: ended.length };
  }
}

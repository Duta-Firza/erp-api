import { Injectable } from '@nestjs/common';
import { inArray } from 'drizzle-orm';
import { uuidv7 } from '../../common/ids/uuidv7';
import { DbContext } from '../../db/db-context';
import { notifications, users } from '../../db/schema';
import { NotificationJobs } from './notification-jobs';
import type { NotificationChannel } from './notification-types';
import { NotificationTypes } from './notification-types';

/** The largest payload a notification may hold, as JSON (PLT-04). */
export const MAX_PAYLOAD_BYTES = 4096;

export interface NotifyInput {
  readonly userId: string;
  /** The company the notification is about; null for account-level ones. */
  readonly companyId?: string | null;
  /** A registered type, for example `approval.requested`. */
  readonly type: string;
  /** Checked against the type's zod schema. */
  readonly payload: unknown;
  /** Narrows the type's channels; never forces one the user turned off. */
  readonly channels?: readonly NotificationChannel[];
  /** A second notification with the same user, type and key is ignored. */
  readonly dedupeKey?: string;
}

/**
 * Stores notifications and queues their delivery (PLT-04). Call it inside the caller's transaction:
 * a tenant request (then `companyId` must be the current company, which RLS checks), a per-company
 * job or the group context. The row commits or rolls back with the caller's change, and email and
 * push are queued only after the commit.
 */
@Injectable()
export class NotificationService {
  constructor(
    private readonly db: DbContext,
    private readonly types: NotificationTypes,
    private readonly jobs: NotificationJobs,
  ) {}

  /** The new notification's ID, or null when skipped (disabled account, duplicate key). */
  async notify(input: NotifyInput): Promise<string | null> {
    const [id] = await this.notifyMany([input]);
    return id ?? null;
  }

  async notifyMany(inputs: readonly NotifyInput[]): Promise<(string | null)[]> {
    if (inputs.length === 0) {
      return [];
    }
    // Validate everything before storing anything: a bad type or payload is a programming error.
    const prepared = inputs.map((input) => {
      const definition = this.types.require(input.type);
      const payload = definition.schema.parse(input.payload) as Record<string, unknown>;
      if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) {
        throw new Error(`The ${input.type} payload is larger than ${MAX_PAYLOAD_BYTES} bytes`);
      }
      return { input, definition, payload };
    });
    const tx = this.db.requireTransaction();
    const userIds = [...new Set(inputs.map((input) => input.userId))];
    const statuses = await tx
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(inArray(users.id, userIds));
    const active = new Set(statuses.filter((row) => row.status === 'active').map((row) => row.id));

    const ids: (string | null)[] = [];
    for (const { input, definition, payload } of prepared) {
      if (!active.has(input.userId)) {
        ids.push(null);
        continue;
      }
      const id = uuidv7();
      const companyId = input.companyId ?? null;
      // No RETURNING: a company context may create a notification for someone else but never read
      // it. The row count tells a duplicate key apart.
      const result = await tx
        .insert(notifications)
        .values({
          id,
          userId: input.userId,
          companyId,
          type: definition.type,
          payload,
          inApp: definition.inApp,
          dedupeKey: input.dedupeKey ?? null,
          // Millisecond precision, so list cursors and "mark all read up to" compare exactly.
          createdAt: new Date(),
        })
        .onConflictDoNothing();
      if ((result.rowCount ?? 0) === 0) {
        ids.push(null);
        continue;
      }
      ids.push(id);
      await this.jobs.deliver({
        notificationId: id,
        userId: input.userId,
        type: definition.type,
        companyId,
        payload,
        channels: input.channels === undefined ? null : [...input.channels],
      });
    }
    return ids;
  }
}

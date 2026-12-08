import { Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import { type NotificationCategory, notificationPreferences } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { diffChanges } from '../audit/audit-changes';
import { type AnyNotificationType, NotificationTypes } from './notification-types';

export interface PreferenceView {
  readonly type: string;
  readonly category: NotificationCategory;
  readonly inApp: boolean;
  readonly email: { readonly value: boolean; readonly default: boolean; readonly locked: boolean };
  readonly push: { readonly value: boolean; readonly default: boolean; readonly locked: boolean };
}

export interface PreferenceChange {
  readonly type: string;
  readonly email?: boolean | undefined;
  readonly push?: boolean | undefined;
}

/**
 * A person's email and push switches per notification type (PLT-04). A row exists only for a type
 * they changed, and null in a column keeps the type's default. The settings apply in every company.
 */
@Injectable()
export class NotificationPreferencesService {
  constructor(
    private readonly db: DbContext,
    private readonly types: NotificationTypes,
    private readonly audit: AuditService,
  ) {}

  /** The types the user can receive, with their values and defaults. */
  async list(userId: string, isGroupSuperAdmin: boolean): Promise<PreferenceView[]> {
    const visible = this.types.all().filter((type) => audienceIncludes(type, isGroupSuperAdmin));
    const rows = await this.rows(userId);
    return visible.map((type) => {
      const row = rows.get(type.type);
      const emailLocked = type.emailLocked === true;
      return {
        type: type.type,
        category: type.category,
        inApp: type.inApp,
        email: {
          value: emailLocked ? true : (row?.email ?? type.email),
          default: type.email,
          locked: emailLocked,
        },
        push: { value: row?.push ?? type.push, default: type.push, locked: false },
      };
    });
  }

  /**
   * Saves changes, each audited with its diff. Unknown types answer `422`, and so does turning off
   * an email that cannot be turned off (`NOTIFICATION_EMAIL_LOCKED`, OPS-05).
   */
  async update(
    userId: string,
    isGroupSuperAdmin: boolean,
    items: readonly PreferenceChange[],
  ): Promise<void> {
    items.forEach((item, index) => {
      const type = this.types.get(item.type);
      if (type === undefined || !audienceIncludes(type, isGroupSuperAdmin)) {
        throw new ProblemException({
          status: 422,
          code: 'NOTIFICATION_TYPE_UNKNOWN',
          detail: `Unknown notification type: ${item.type}`,
          errors: [
            {
              path: `items.${index}.type`,
              code: 'NOTIFICATION_TYPE_UNKNOWN',
              message: 'Unknown notification type',
            },
          ],
        });
      }
      if (type.emailLocked === true && item.email === false) {
        throw new ProblemException({
          status: 422,
          code: 'NOTIFICATION_EMAIL_LOCKED',
          detail: `The email of ${item.type} is always sent.`,
          errors: [
            {
              path: `items.${index}.email`,
              code: 'NOTIFICATION_EMAIL_LOCKED',
              message: 'This email is always sent, for your account security',
            },
          ],
        });
      }
    });
    await this.db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(notificationPreferences)
        .where(
          and(
            eq(notificationPreferences.userId, userId),
            inArray(
              notificationPreferences.type,
              items.map((item) => item.type),
            ),
          ),
        )
        .for('update');
      const byType = new Map(existing.map((row) => [row.type, row]));
      for (const item of items) {
        const type = this.types.require(item.type);
        const before = byType.get(item.type);
        const beforeValues = {
          email: before?.email ?? type.email,
          push: before?.push ?? type.push,
        };
        const email = item.email ?? before?.email ?? null;
        const push = item.push ?? before?.push ?? null;
        const afterValues = { email: email ?? type.email, push: push ?? type.push };
        await tx
          .insert(notificationPreferences)
          .values({ userId, type: item.type, email, push, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: [notificationPreferences.userId, notificationPreferences.type],
            set: { email, push, updatedAt: new Date() },
          });
        const changes = diffChanges(beforeValues, afterValues);
        if (Object.keys(changes).length > 0) {
          await this.audit.record({
            entityType: 'notification_preference',
            entityId: userId,
            action: 'update',
            companyId: null,
            changes,
            metadata: { type: item.type },
          });
        }
      }
    });
  }

  /** The effective email and push settings of one type for a user (delivery). */
  async effective(
    userId: string,
    type: AnyNotificationType,
  ): Promise<{ email: boolean; push: boolean }> {
    const row = (await this.rows(userId, [type.type])).get(type.type);
    return {
      email: type.emailLocked === true || (row?.email ?? type.email),
      push: row?.push ?? type.push,
    };
  }

  private async rows(userId: string, types?: readonly string[]) {
    const rows = await this.db.transaction((tx) =>
      tx
        .select()
        .from(notificationPreferences)
        .where(
          and(
            eq(notificationPreferences.userId, userId),
            types === undefined ? undefined : inArray(notificationPreferences.type, [...types]),
          ),
        ),
    );
    return new Map(rows.map((row) => [row.type, row]));
  }
}

function audienceIncludes(type: AnyNotificationType, isGroupSuperAdmin: boolean): boolean {
  return (type.audience ?? 'everyone') === 'everyone' || isGroupSuperAdmin;
}

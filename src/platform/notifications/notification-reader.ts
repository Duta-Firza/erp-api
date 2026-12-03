import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, inArray, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type CompanyRow,
  type Locale,
  type NotificationCategory,
  notifications,
} from '../../db/schema';
import { UsersService } from '../../iam/users/users.service';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { notificationUrl } from './notification-links';
import { NotificationTypes } from './notification-types';

export interface NotificationView {
  readonly id: string;
  readonly type: string;
  readonly category: NotificationCategory;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly company: { id: string; code: string; displayName: string } | null;
  readonly createdAt: string;
  readonly readAt: string | null;
}

/**
 * Reads a person's notifications in the self context (PLT-04): one list across companies, without
 * the companies they can no longer open, rendered at read time in their current language.
 */
@Injectable()
export class NotificationReader {
  constructor(
    private readonly db: DbContext,
    private readonly types: NotificationTypes,
    private readonly openable: OpenableCompanies,
    private readonly users: UsersService,
  ) {}

  async list(
    userId: string,
    query: { unread: boolean; limit: number; cursor?: string | undefined },
  ): Promise<{ data: NotificationView[]; nextCursor: string | null }> {
    const companies = await this.openableCompanies(userId);
    const locale = await this.localeOf(userId);
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const rows = await this.db.withSelf((tx) =>
      tx
        .select()
        .from(notifications)
        .where(
          and(
            this.visible(userId, companies),
            query.unread ? isNull(notifications.readAt) : undefined,
            after === undefined
              ? undefined
              : sql`(${notifications.createdAt}, ${notifications.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(query.limit + 1),
    );
    const page = toPage(rows, query.limit, (row) => [row.createdAt.toISOString(), row.id]);
    return {
      data: page.data.map((row) => {
        const definition = this.types.require(row.type);
        const company = row.companyId === null ? null : (companies.get(row.companyId) ?? null);
        const payload = definition.schema.safeParse(row.payload);
        const rendered = payload.success
          ? definition.render(locale, payload.data, 'full')
          : { title: row.type, body: '', path: '' };
        return {
          id: row.id,
          type: row.type,
          category: definition.category,
          title: rendered.title,
          body: rendered.body,
          url: notificationUrl(company, rendered.path),
          company:
            company === null
              ? null
              : { id: company.id, code: company.code, displayName: company.displayName },
          createdAt: row.createdAt.toISOString(),
          readAt: row.readAt?.toISOString() ?? null,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  async unreadCount(userId: string): Promise<number> {
    const companies = await this.openableCompanies(userId);
    const [row] = await this.db.withSelf((tx) =>
      tx
        .select({ value: count() })
        .from(notifications)
        .where(and(this.visible(userId, companies), isNull(notifications.readAt))),
    );
    return row?.value ?? 0;
  }

  /** Marks one notification read (also when it already is). `404` when it is not the user's. */
  async markRead(userId: string, id: string, now: Date = new Date()): Promise<void> {
    await this.db.withSelf(async (tx) => {
      const [row] = await tx
        .select({ id: notifications.id, readAt: notifications.readAt })
        .from(notifications)
        .where(and(eq(notifications.id, id), eq(notifications.userId, userId)));
      if (row === undefined) {
        throw notFoundProblem('No such notification.');
      }
      if (row.readAt === null) {
        await tx
          .update(notifications)
          .set({ readAt: now })
          .where(and(eq(notifications.id, id), isNull(notifications.readAt)));
      }
    });
  }

  /** Marks every unread notification created up to `upTo` read; returns how many. */
  async markAllRead(userId: string, upTo: Date, now: Date = new Date()): Promise<number> {
    return this.db.withSelf(async (tx) => {
      const updated = await tx
        .update(notifications)
        .set({ readAt: now })
        .where(
          and(
            eq(notifications.userId, userId),
            isNull(notifications.readAt),
            lte(notifications.createdAt, upTo),
          ),
        )
        .returning({ id: notifications.id });
      return updated.length;
    });
  }

  /** In-app rows of registered types about no company or a company the user can still open. */
  private visible(userId: string, companies: ReadonlyMap<string, CompanyRow>): SQL | undefined {
    const ids = [...companies.keys()];
    return and(
      eq(notifications.userId, userId),
      eq(notifications.inApp, true),
      inArray(notifications.type, this.types.names()),
      ids.length === 0
        ? isNull(notifications.companyId)
        : or(isNull(notifications.companyId), inArray(notifications.companyId, ids)),
    );
  }

  private async openableCompanies(userId: string): Promise<Map<string, CompanyRow>> {
    const own = await this.openable.ofUser(userId);
    return new Map(own.companies.map((item) => [item.company.id, item.company]));
  }

  private async localeOf(userId: string): Promise<Locale> {
    return (await this.users.findById(userId))?.locale ?? 'id';
  }
}

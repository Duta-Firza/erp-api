import { Injectable } from '@nestjs/common';
import { and, count, desc, eq, gte, inArray, lt, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  companies,
  type FeedbackCategory,
  type FeedbackStatus,
  feedback,
  files,
  users,
} from '../../db/schema';
import { MembershipService } from '../../iam/access/membership.service';
import { GroupRoleAssignmentsService } from '../../iam/roles/group-role-assignments.service';
import { parseUserAgent } from '../../iam/sessions/user-agent';
import { AuditService } from '../audit/audit.service';
import { NotificationService } from '../notifications/notification.service';
import { FilesService } from '../storage/files.service';
import type {
  CreateFeedbackInput,
  FeedbackDetail,
  FeedbackListItem,
  ListFeedbackQuery,
  UpdateFeedbackInput,
} from './feedback.schemas';
import {
  attachmentAcceptable,
  attachmentInvalid,
  excerptOf,
  feedbackRange,
  firstLineOf,
  statusChange,
} from './feedback-rules';

/** "Terbuka": the inbox's default filter. */
const OPEN_STATUSES: readonly FeedbackStatus[] = ['new', 'in_review'];

const statusChanger = alias(users, 'status_changer');

/**
 * "Kirim masukan" and the feedback inbox (OPS-06). `feedback` is group-scoped (no RLS): the API
 * guards it. The reporter's screenshot is a `group`-scope file, read in the self context while it
 * is attached and in the group context by the inbox. The message and the note never reach the
 * audit log, notifications or logs.
 */
@Injectable()
export class FeedbackService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly notifications: NotificationService,
    private readonly membership: MembershipService,
    private readonly groupRoles: GroupRoleAssignmentsService,
  ) {}

  /**
   * Stores an item with status `new` and notifies every active Group Super Admin except the
   * reporter. The active company is kept only when the reporter can open it.
   */
  async create(input: CreateFeedbackInput, now: Date = new Date()): Promise<{ id: string }> {
    const userId = requireUser();
    const context = input.context;
    const companyId = await this.openableCompany(userId, context.companyId);
    try {
      return await this.db.withSelf(async (tx) => {
        const attachmentFileId =
          input.attachmentFileId === undefined
            ? null
            : await this.acceptAttachment(tx, input.attachmentFileId, userId, now);
        const [row] = await tx
          .insert(feedback)
          .values({
            reporterUserId: userId,
            category: input.category,
            message: input.message,
            attachmentFileId,
            contextCompanyId: companyId,
            route: context.route,
            appVersion: context.appVersion,
            appRelease: context.appRelease ?? null,
            userAgent: currentRequestContext()?.userAgent ?? '',
            client: {
              viewport: context.viewport,
              displayMode: context.displayMode,
              language: context.language,
              timezone: context.timezone,
              online: context.online,
              ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
              ...(context.errorEventId === undefined ? {} : { errorEventId: context.errorEventId }),
            },
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: feedback.id });
        if (row === undefined) {
          throw new Error('insert into feedback returned nothing');
        }
        await this.audit.record({
          entityType: 'feedback',
          entityId: row.id,
          action: 'create',
          companyId: null,
          metadata: { category: input.category, hasAttachment: attachmentFileId !== null },
        });
        await this.notifyAdmins(tx, row.id, input.category, userId);
        return { id: row.id };
      });
    } catch (error) {
      // Two items racing for one screenshot: the unique index keeps it on the first.
      if (uniqueViolationConstraint(error) === 'feedback_attachment_file_key') {
        throw attachmentInvalid();
      }
      throw error;
    }
  }

  /** The reporter's own items, newest first ("Masukan saya"). Never the admin note. */
  async listMine(query: { limit: number; cursor?: string | undefined }) {
    const userId = requireUser();
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const rows = await this.db.executor
      .select({
        id: feedback.id,
        category: feedback.category,
        status: feedback.status,
        message: feedback.message,
        createdAt: feedback.createdAt,
        resolvedAt: feedback.resolvedAt,
      })
      .from(feedback)
      .where(and(eq(feedback.reporterUserId, userId), cursorAfter(after)))
      .orderBy(desc(feedback.createdAt), desc(feedback.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [row.createdAt.toISOString(), row.id]);
    return {
      data: page.data.map((row) => ({
        id: row.id,
        category: row.category,
        status: row.status,
        excerpt: firstLineOf(row.message),
        createdAt: row.createdAt.toISOString(),
        resolvedAt: row.resolvedAt?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }

  /** The inbox, newest first. Defaults to the open items ("Terbuka"). */
  async list(
    query: ListFeedbackQuery,
  ): Promise<{ data: FeedbackListItem[]; nextCursor: string | null }> {
    const range = feedbackRange(query);
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const statuses =
      query.status === undefined || query.status.length === 0 ? OPEN_STATUSES : query.status;
    const conditions: (SQL | undefined)[] = [
      inArray(feedback.status, [...statuses]),
      query.category === undefined ? undefined : eq(feedback.category, query.category),
      query.companyId === undefined ? undefined : eq(feedback.contextCompanyId, query.companyId),
      range.from === null ? undefined : gte(feedback.createdAt, range.from),
      range.to === null ? undefined : lt(feedback.createdAt, range.to),
      cursorAfter(after),
    ];
    const rows = await this.db.executor
      .select({
        id: feedback.id,
        category: feedback.category,
        status: feedback.status,
        message: feedback.message,
        attachmentFileId: feedback.attachmentFileId,
        createdAt: feedback.createdAt,
        reporterId: users.id,
        reporterName: users.fullName,
        reporterAvatarFileId: users.avatarFileId,
        companyId: companies.id,
        companyCode: companies.code,
        companyName: companies.displayName,
      })
      .from(feedback)
      .innerJoin(users, eq(users.id, feedback.reporterUserId))
      .leftJoin(companies, eq(companies.id, feedback.contextCompanyId))
      .where(and(...conditions))
      .orderBy(desc(feedback.createdAt), desc(feedback.id))
      .limit(query.limit + 1);
    const page = toPage(rows, query.limit, (row) => [row.createdAt.toISOString(), row.id]);
    return {
      data: await Promise.all(
        page.data.map(async (row) => ({
          id: row.id,
          category: row.category,
          status: row.status,
          excerpt: excerptOf(row.message),
          hasAttachment: row.attachmentFileId !== null,
          reporter: {
            id: row.reporterId,
            fullName: row.reporterName,
            avatarUrl: await this.files.imageUrl(row.reporterAvatarFileId, 'avatar', null),
          },
          company:
            row.companyId === null || row.companyCode === null || row.companyName === null
              ? null
              : { id: row.companyId, code: row.companyCode, displayName: row.companyName },
          createdAt: row.createdAt.toISOString(),
        })),
      ),
      nextCursor: page.nextCursor,
    };
  }

  /** The open counts for the navigation ("Baru 3 · Ditinjau 1"). */
  async summary(): Promise<{ new: number; inReview: number }> {
    const rows = await this.db.executor
      .select({ status: feedback.status, total: count() })
      .from(feedback)
      .where(inArray(feedback.status, [...OPEN_STATUSES]))
      .groupBy(feedback.status);
    const totalOf = (status: FeedbackStatus) =>
      rows.find((row) => row.status === status)?.total ?? 0;
    return { new: totalOf('new'), inReview: totalOf('in_review') };
  }

  /**
   * One item with its context, the reporter's email and a presigned screenshot URL (5 minutes).
   * Runs in the group context (after the group permission check) to read the screenshot.
   */
  async get(id: string): Promise<FeedbackDetail> {
    return this.db.withGroupScope(async (tx) => {
      const [row] = await tx
        .select({
          item: feedback,
          reporterName: users.fullName,
          reporterEmail: users.email,
          reporterAvatarFileId: users.avatarFileId,
          companyCode: companies.code,
          companyName: companies.displayName,
          changerName: statusChanger.fullName,
        })
        .from(feedback)
        .innerJoin(users, eq(users.id, feedback.reporterUserId))
        .leftJoin(companies, eq(companies.id, feedback.contextCompanyId))
        .leftJoin(statusChanger, eq(statusChanger.id, feedback.statusChangedBy))
        .where(eq(feedback.id, id))
        .limit(1);
      if (row === undefined) {
        throw notFoundProblem('No such feedback item.');
      }
      const item = row.item;
      const device = parseUserAgent(item.userAgent === '' ? null : item.userAgent);
      return {
        id: item.id,
        category: item.category,
        status: item.status,
        excerpt: excerptOf(item.message),
        hasAttachment: item.attachmentFileId !== null,
        message: item.message,
        adminNote: item.adminNote,
        reporter: {
          id: item.reporterUserId,
          fullName: row.reporterName,
          email: row.reporterEmail,
          avatarUrl: await this.files.imageUrl(row.reporterAvatarFileId, 'avatar', null),
        },
        company:
          item.contextCompanyId === null || row.companyCode === null || row.companyName === null
            ? null
            : { id: item.contextCompanyId, code: row.companyCode, displayName: row.companyName },
        context: {
          route: item.route,
          appVersion: item.appVersion,
          appRelease: item.appRelease,
          device: {
            label: device.label,
            browser: device.browser,
            os: device.os,
            kind: device.kind,
          },
          viewport: item.client.viewport,
          displayMode: item.client.displayMode,
          language: item.client.language,
          timezone: item.client.timezone,
          online: item.client.online,
          requestId: item.client.requestId ?? null,
          errorEventId: item.client.errorEventId ?? null,
        },
        attachment: await this.attachmentOf(tx, item.attachmentFileId),
        statusChangedAt: item.statusChangedAt?.toISOString() ?? null,
        statusChangedBy:
          item.statusChangedBy === null || row.changerName === null
            ? null
            : { id: item.statusChangedBy, fullName: row.changerName },
        resolvedAt: item.resolvedAt?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      };
    });
  }

  /**
   * Changes the status and the internal note. The first time an item becomes `done`, its reporter
   * gets `feedback.resolved` (deduplicated by the item ID). The audit entry keeps the status change
   * and whether the note changed, never the note.
   */
  async update(
    id: string,
    patch: UpdateFeedbackInput,
    now: Date = new Date(),
  ): Promise<FeedbackDetail> {
    const actor = requireUser();
    await this.db.withGroupScope(async (tx) => {
      const [before] = await tx.select().from(feedback).where(eq(feedback.id, id)).for('update');
      if (before === undefined) {
        throw notFoundProblem('No such feedback item.');
      }
      const change = statusChange(before, patch.status, actor, now);
      const nextNote = patch.adminNote === undefined ? before.adminNote : patch.adminNote || null;
      const noteChanged = nextNote !== before.adminNote;
      if (change === null && !noteChanged) {
        return;
      }
      await tx
        .update(feedback)
        .set({ ...(change ?? {}), adminNote: nextNote, updatedAt: now })
        .where(eq(feedback.id, id));
      await this.audit.record({
        entityType: 'feedback',
        entityId: id,
        action: 'update',
        companyId: null,
        changes: change === null ? null : { status: { from: before.status, to: change.status } },
        metadata: noteChanged ? { adminNoteChanged: true } : null,
      });
      if (change?.status === 'done') {
        await this.notifications.notify({
          userId: before.reporterUserId,
          type: 'feedback.resolved',
          payload: { feedbackId: id, category: before.category },
          dedupeKey: id,
        });
      }
    });
    return this.get(id);
  }

  /** The active company, kept only when it exists and the reporter can open it. */
  private async openableCompany(
    userId: string,
    companyId: string | undefined,
  ): Promise<string | null> {
    if (companyId === undefined) {
      return null;
    }
    const [company] = await this.db.executor
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    return company !== undefined && (await this.membership.canOpen(userId, companyId))
      ? companyId
      : null;
  }

  /** The screenshot of a new item: checked against the attachment rule in the self context. */
  private async acceptAttachment(
    tx: Transaction,
    fileId: string,
    userId: string,
    now: Date,
  ): Promise<string> {
    const [file] = await tx.select().from(files).where(eq(files.id, fileId)).limit(1);
    const [used] = await tx
      .select({ id: feedback.id })
      .from(feedback)
      .where(eq(feedback.attachmentFileId, fileId))
      .limit(1);
    if (!attachmentAcceptable(file, userId, used?.id, now) || file === undefined) {
      throw attachmentInvalid();
    }
    return file.id;
  }

  private async attachmentOf(
    tx: Transaction,
    fileId: string | null,
  ): Promise<FeedbackDetail['attachment']> {
    if (fileId === null) {
      return null;
    }
    const [file] = await tx.select().from(files).where(eq(files.id, fileId)).limit(1);
    if (file === undefined || file.deletedAt !== null) {
      return null;
    }
    const { url } = await this.files.downloadUrl(file);
    return { id: file.id, url, mimeType: file.mimeType, sizeBytes: file.sizeBytes };
  }

  private async notifyAdmins(
    tx: Transaction,
    feedbackId: string,
    category: FeedbackCategory,
    reporterUserId: string,
  ): Promise<void> {
    const [reporter] = await tx
      .select({ fullName: users.fullName })
      .from(users)
      .where(eq(users.id, reporterUserId));
    const admins = (await this.groupRoles.activeHolderIds('group_super_admin')).filter(
      (adminId) => adminId !== reporterUserId,
    );
    await this.notifications.notifyMany(
      admins.map((adminId) => ({
        userId: adminId,
        type: 'feedback.received',
        payload: { feedbackId, category, reporterName: reporter?.fullName ?? '-' },
        dedupeKey: feedbackId,
      })),
    );
  }
}

/** Rows after the cursor `[createdAt, id]`, newest first. */
function cursorAfter(after: string[] | undefined): SQL | undefined {
  return after === undefined
    ? undefined
    : sql`(${feedback.createdAt}, ${feedback.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`;
}

function requireUser(): string {
  const userId = currentUserId();
  if (userId === null) {
    throw new Error('Feedback needs a signed-in user');
  }
  return userId;
}

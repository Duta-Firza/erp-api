import { Injectable, Logger } from '@nestjs/common';
import { and, eq, isNotNull, isNull, lt } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { type FilePurpose, type FileRow, files } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { createdValues } from '../audit/audit-changes';
import { contentDisposition, fileKey } from './file-purposes';
import { ObjectStorage, StorageUnavailableError } from './object-storage';

/** Download URLs, including image URLs embedded in responses, work for 5 minutes (PLT-02). */
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
/** Soft-deleted files are purged from storage after 30 days. */
export const PURGE_AFTER_MS = 30 * 24 * 3600_000;

export interface NewFile {
  readonly id: string;
  readonly companyId: string | null;
  readonly purpose: FilePurpose;
  readonly originalName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/**
 * The `files` table (PLT-02, a mixed platform table). Company rows are read and written in their
 * company's tenant context; shared rows (group logo, avatars) are readable in any context and
 * updatable by their owner or in the group context. Every method joins the active transaction.
 */
@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly storage: ObjectStorage,
  ) {}

  /** Inserts the row of an uploaded file and audits `file · create`. */
  async insert(file: NewFile): Promise<FileRow> {
    return this.db.transaction(async (tx) => {
      const actor = currentUserId();
      const [row] = await tx
        .insert(files)
        .values({
          ...file,
          storageKey: fileKey(file),
          ownerUserId: actor,
          createdBy: actor,
        })
        .returning();
      if (row === undefined) {
        throw new Error('insert into files returned nothing');
      }
      await this.audit.record({
        entityType: 'file',
        entityId: row.id,
        action: 'create',
        companyId: row.companyId,
        changes: createdValues({
          purpose: row.purpose,
          originalName: row.originalName,
          mimeType: row.mimeType,
          sizeBytes: row.sizeBytes,
        }),
      });
      return row;
    });
  }

  /**
   * A file that is not deleted, by ID and purpose, visible in the active context: shared rows in any
   * context, company rows only in their company's tenant context.
   */
  async findUsable(id: string, purpose: FilePurpose): Promise<FileRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.purpose, purpose), isNull(files.deletedAt)))
      .limit(1);
    return row;
  }

  /** A shared file (no company) that is not deleted. */
  async findShared(id: string): Promise<FileRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(files)
      .where(and(eq(files.id, id), isNull(files.companyId), isNull(files.deletedAt)))
      .limit(1);
    return row;
  }

  /** A company file that is not deleted, read in that company's tenant context. */
  async findInCompany(companyId: string, id: string): Promise<FileRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(files)
        .where(and(eq(files.companyId, companyId), eq(files.id, id), isNull(files.deletedAt)))
        .limit(1);
      return row;
    });
  }

  /**
   * Soft-deletes a file (purged from storage after 30 days) and audits `file · delete`. Returns
   * false when no such file is visible and not yet deleted in the active context.
   */
  async softDelete(id: string, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(files)
        .set({ deletedAt: new Date() })
        .where(and(eq(files.id, id), isNull(files.deletedAt)))
        .returning({ id: files.id, companyId: files.companyId, purpose: files.purpose });
      if (row === undefined) {
        this.logger.warn(`File ${id} was not deleted: not visible here or already deleted`);
        return false;
      }
      await this.audit.record({
        entityType: 'file',
        entityId: row.id,
        action: 'delete',
        companyId: row.companyId,
        metadata: { purpose: row.purpose, reason },
      });
      return true;
    });
  }

  /** A presigned download URL with the original name (`Content-Disposition: attachment`). */
  async downloadUrl(row: FileRow): Promise<{ url: string; expiresAt: string }> {
    const expiresAt = new Date(Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000);
    const disposition = row.mimeType.startsWith('image/') ? 'inline' : 'attachment';
    const url = await this.storage.presignGet(row.storageKey, DOWNLOAD_URL_TTL_SECONDS, {
      contentDisposition: contentDisposition(disposition, row.originalName),
    });
    return { url, expiresAt: expiresAt.toISOString() };
  }

  /**
   * The presigned URL of an image for API responses (`logoUrl`, `avatarUrl`), built from its key
   * alone (no read), or `null` without an image or without storage.
   */
  async imageUrl(
    fileId: string | null,
    purpose: 'group_logo' | 'company_logo' | 'avatar',
    companyId: string | null,
  ): Promise<string | null> {
    if (fileId === null || !this.storage.configured) {
      return null;
    }
    try {
      return await this.storage.presignGet(
        fileKey({ id: fileId, purpose, companyId }),
        DOWNLOAD_URL_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `Could not presign a ${purpose} URL: ${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
  }

  /**
   * Purges the soft-deleted files deleted before `cutoff` from storage and marks them `purged_at`:
   * the company's rows in a tenant context, the rows without a company in the group context. Run
   * it in each company's tenant context and once in the group context.
   */
  async purgeDeleted(cutoff: Date): Promise<number> {
    // The group context can read company rows too (`group_read`, OPS-06) but update only rows
    // without a company: each company's rows are purged in its own tenant context.
    const context = this.db.current;
    const scope =
      context?.kind === 'tenant' && context.companyId !== null
        ? eq(files.companyId, context.companyId)
        : isNull(files.companyId);
    const due = await this.db.executor
      .select({ id: files.id, storageKey: files.storageKey })
      .from(files)
      .where(
        and(scope, isNotNull(files.deletedAt), lt(files.deletedAt, cutoff), isNull(files.purgedAt)),
      );
    let purged = 0;
    for (const row of due) {
      try {
        await this.storage.delete(row.storageKey);
      } catch (error) {
        if (error instanceof StorageUnavailableError) {
          this.logger.warn(`Could not purge file ${row.id}; the next run retries`);
          continue;
        }
        throw error;
      }
      await this.db.executor
        .update(files)
        .set({ purgedAt: new Date() })
        .where(eq(files.id, row.id));
      await this.audit.record({
        entityType: 'file',
        entityId: row.id,
        action: 'purge',
      });
      purged += 1;
    }
    return purged;
  }
}

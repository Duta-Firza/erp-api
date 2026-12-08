import { Injectable, Logger } from '@nestjs/common';
import { and, inArray, isNotNull, lt } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { feedback } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { FilesService } from '../storage/files.service';
import { purgeCutoff } from './feedback-rules';

export interface FeedbackPurgeResult {
  readonly deleted: number;
  readonly screenshots: number;
}

/**
 * The daily `platform.feedback.purge` (OPS-06, 04:00 WIB, `system` queue): deletes items resolved
 * more than 12 months ago and soft-deletes their screenshots, which `files.cleanup` removes from
 * storage 30 days later. One audit entry per run, with the count. Needs a job (system) context.
 */
@Injectable()
export class FeedbackPurge {
  private readonly logger = new Logger(FeedbackPurge.name);

  constructor(
    private readonly db: DbContext,
    private readonly files: FilesService,
    private readonly audit: AuditService,
  ) {}

  async run(now: Date = new Date()): Promise<FeedbackPurgeResult> {
    const cutoff = purgeCutoff(now);
    const result = await this.db.withGroupScope(async (tx) => {
      const due = await tx
        .select({ id: feedback.id, attachmentFileId: feedback.attachmentFileId })
        .from(feedback)
        .where(and(isNotNull(feedback.resolvedAt), lt(feedback.resolvedAt, cutoff)));
      if (due.length > 0) {
        await tx.delete(feedback).where(
          inArray(
            feedback.id,
            due.map((row) => row.id),
          ),
        );
      }
      let screenshots = 0;
      for (const row of due) {
        if (
          row.attachmentFileId !== null &&
          (await this.files.softDelete(row.attachmentFileId, 'feedback_purged'))
        ) {
          screenshots += 1;
        }
      }
      await this.audit.record({
        entityType: 'feedback',
        action: 'purge',
        companyId: null,
        metadata: { count: due.length, screenshots, resolvedBefore: cutoff.toISOString() },
      });
      return { deleted: due.length, screenshots };
    });
    this.logger.log(
      `Purged ${result.deleted} feedback items and ${result.screenshots} screenshots`,
    );
    return result;
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { DbContext } from '../../../db/db-context';
import { CompaniesService } from '../../../org/companies/companies.service';
import { TMP_PREFIX } from '../file-purposes';
import { FilesService, PURGE_AFTER_MS } from '../files.service';
import { ObjectStorage } from '../object-storage';
import type { CleanupFilesResult } from './storage.queue';

/** Temporary upload objects are deleted after this long (PLT-02). */
export const TMP_MAX_AGE_MS = 24 * 3600_000;

/**
 * The daily `files.cleanup` job (PLT-02). Company files are purged in each company's tenant
 * context, shared files in the group context (jobs may enter it, ADR 0009).
 */
@Injectable()
export class FilesCleanup {
  private readonly logger = new Logger(FilesCleanup.name);

  constructor(
    private readonly db: DbContext,
    private readonly storage: ObjectStorage,
    private readonly files: FilesService,
    private readonly companies: CompaniesService,
  ) {}

  /** Needs a job (system) context. */
  async run(now: Date = new Date()): Promise<CleanupFilesResult> {
    const stale = await this.storage.listOlderThan(
      TMP_PREFIX,
      new Date(now.getTime() - TMP_MAX_AGE_MS),
    );
    for (const key of stale) {
      await this.storage.delete(key);
    }
    const cutoff = new Date(now.getTime() - PURGE_AFTER_MS);
    let purged = await this.db.withGroupScope(() => this.files.purgeDeleted(cutoff));
    for (const company of await this.companies.all({ activeOnly: false })) {
      purged += await this.db.withTenant(company.id, () => this.files.purgeDeleted(cutoff));
    }
    this.logger.log(`Deleted ${stale.length} temporary uploads and purged ${purged} files`);
    return { temporaryDeleted: stale.length, purged };
  }
}

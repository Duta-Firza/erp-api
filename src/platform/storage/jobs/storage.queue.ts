/** Queue for object storage housekeeping (PLT-02). */
export const STORAGE_QUEUE = 'storage';

export const StorageJob = {
  /**
   * Daily: deletes temporary upload objects older than 24 hours and purges soft-deleted files
   * from storage 30 days after their deletion.
   */
  CleanupFiles: 'files.cleanup',
} as const;

/** 02:00 every day, Jakarta time. */
export const CLEANUP_FILES_SCHEDULE = { pattern: '0 2 * * *', tz: 'Asia/Jakarta' } as const;

export interface CleanupFilesResult {
  readonly temporaryDeleted: number;
  readonly purged: number;
}

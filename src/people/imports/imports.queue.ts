/** Queue for employee imports (PPL-04): one job at a time per worker. */
export const IMPORTS_QUEUE = 'people-imports';

export const ImportJob = {
  /** Reads and validates an uploaded file. `{ companyId, importId }`. */
  Validate: 'people.import.validate',
  /** Creates the valid rows of a confirmed import. `{ companyId, importId }`. */
  Commit: 'people.import.commit',
  /** Daily: deletes imports older than 30 days with their rows, and soft-deletes their files. */
  Cleanup: 'people.import.cleanup',
} as const;

export interface ImportJobData {
  readonly companyId: string;
  readonly importId: string;
}

/** Imports and their rows are kept this long. */
export const IMPORT_RETENTION_MS = 30 * 24 * 3600_000;

/** The scheduler ID and repeat options of the daily cleanup: 03:00 Jakarta time. */
export const CLEANUP_SCHEDULE = {
  id: ImportJob.Cleanup,
  repeat: { pattern: '0 3 * * *', tz: 'Asia/Jakarta' },
} as const;

/**
 * Retries for the jobs. The request queues a job before its transaction commits, so the job may
 * run before the import is visible and then retries (1, 2, 4, 8 s). A validation starts over; a
 * commit resumes where it stopped (each row has its own transaction).
 */
export const IMPORT_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1_000 },
} as const;

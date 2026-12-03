/** The opening-balance import jobs on the `leave` queue (LEV-08). `{ companyId, importId }`. */
export const LeaveImportJob = {
  /** Reads and validates an uploaded file. */
  Validate: 'leave.imports.validate',
  /** Writes the valid rows of a confirmed import. */
  Commit: 'leave.imports.commit',
  /** Daily: deletes imports older than 30 days with their rows, and soft-deletes their files. */
  Cleanup: 'leave.imports.cleanup',
} as const;

export interface LeaveImportJobData {
  readonly companyId: string;
  readonly importId: string;
}

/** Imports and their rows are kept this long; the ledger rows they wrote stay. */
export const BALANCE_IMPORT_RETENTION_MS = 30 * 24 * 3600_000;

/** The scheduler ID and repeat options of the daily cleanup: 03:30 Jakarta time. */
export const BALANCE_IMPORT_CLEANUP_SCHEDULE = {
  id: LeaveImportJob.Cleanup,
  repeat: { pattern: '30 3 * * *', tz: 'Asia/Jakarta' },
} as const;

/**
 * A running import whose job has made no progress (`updated_at`) for this long is stalled: it is
 * failed with `IMPORT_STALLED` when the company starts a new import or the import is read.
 */
export const BALANCE_IMPORT_STALLED_AFTER_MS = 30 * 60_000;

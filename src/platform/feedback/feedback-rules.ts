import { ProblemException } from '../../common/problem/problem.exception';
import type { FeedbackRow, FeedbackStatus, FileRow } from '../../db/schema';

/** The inbox shows the first 140 characters of a message. */
export const EXCERPT_LENGTH = 140;
/** A screenshot must have been uploaded within this long before it is attached. */
export const ATTACHMENT_MAX_AGE_MS = 3600_000;
/** Resolved items are deleted this many months after they were resolved. */
export const RETENTION_MONTHS = 12;
/** The inbox's date filter spans at most a year (366 days, for leap years). */
export const MAX_RANGE_MS = 366 * 24 * 3600_000;

/** The first 140 characters, with runs of whitespace (line breaks) turned into one space. */
export function excerptOf(message: string): string {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT_LENGTH ? `${flat.slice(0, EXCERPT_LENGTH - 1)}…` : flat;
}

/** "Masukan saya" shows the first line, at most 140 characters. */
export function firstLineOf(message: string): string {
  const line = message.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line.length > EXCERPT_LENGTH ? `${line.slice(0, EXCERPT_LENGTH - 1)}…` : line;
}

/**
 * Whether a file may be attached: a completed `feedback_attachment` of the reporter, uploaded in
 * the last hour, not deleted and not used by another item (`usedBy`).
 */
export function attachmentAcceptable(
  file: Pick<FileRow, 'purpose' | 'ownerUserId' | 'createdAt' | 'deletedAt'> | undefined,
  reporterUserId: string,
  usedBy: string | undefined,
  now: Date,
): boolean {
  return (
    file !== undefined &&
    file.purpose === 'feedback_attachment' &&
    file.ownerUserId === reporterUserId &&
    file.deletedAt === null &&
    now.getTime() - file.createdAt.getTime() <= ATTACHMENT_MAX_AGE_MS &&
    usedBy === undefined
  );
}

export function attachmentInvalid(): ProblemException {
  return new ProblemException({
    status: 422,
    code: 'FEEDBACK_ATTACHMENT_INVALID',
    detail:
      'The screenshot is not a completed feedback upload of yours from the last hour, or it is ' +
      'already attached to another item.',
    errors: [
      {
        path: 'attachmentFileId',
        code: 'FEEDBACK_ATTACHMENT_INVALID',
        message: 'Upload the screenshot again.',
      },
    ],
  });
}

/**
 * The inbox's date range: `from` before `to`, at most a year. Otherwise `422 VALIDATION_FAILED`
 * with a field error on `from`.
 */
export function feedbackRange(input: {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}): { from: Date | null; to: Date | null } {
  const from = input.from === undefined ? null : new Date(input.from);
  const to = input.to === undefined ? null : new Date(input.to);
  if (from !== null && to !== null) {
    if (from.getTime() >= to.getTime()) {
      throw rangeProblem('`from` must be before `to`.');
    }
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw rangeProblem('The date range may span at most 1 year.');
    }
  }
  return { from, to };
}

function rangeProblem(message: string): ProblemException {
  return new ProblemException({
    status: 422,
    code: 'VALIDATION_FAILED',
    detail: message,
    errors: [{ path: 'from', code: 'INVALID_RANGE', message }],
  });
}

/** Items resolved before this instant are purged: 12 calendar months before `now`. */
export function purgeCutoff(now: Date): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - RETENTION_MONTHS);
  return cutoff;
}

export interface StatusChange {
  readonly status: FeedbackStatus;
  readonly statusChangedAt: Date;
  readonly statusChangedBy: string;
  readonly resolvedAt: Date | null;
}

/**
 * The columns a status change writes, or null when the status stays. Any status may follow any
 * other; `resolved_at` is set when an item becomes `done` and cleared when it leaves `done`.
 */
export function statusChange(
  before: Pick<FeedbackRow, 'status' | 'resolvedAt'>,
  next: FeedbackStatus | undefined,
  actorUserId: string,
  now: Date,
): StatusChange | null {
  if (next === undefined || next === before.status) {
    return null;
  }
  return {
    status: next,
    statusChangedAt: now,
    statusChangedBy: actorUserId,
    resolvedAt: next === 'done' ? now : null,
  };
}

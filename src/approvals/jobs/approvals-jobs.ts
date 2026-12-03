import { Injectable } from '@nestjs/common';
import { DbContext } from '../../db/db-context';

/** Queue of the approval engine's background work (APR-01). */
export const APPROVALS_QUEUE = 'approvals';

export const ApprovalsJob = {
  /** Hourly: the daily reminder digest of the companies whose local hour is 08. */
  Remind: 'approvals.remind',
  /** Hourly: the nightly safety check of the companies whose local hour is 01. */
  VerifyAssignees: 'approvals.assignees.verify',
  /** A disabled user's pending steps are re-resolved in every company. `{ userId }`. */
  UserDisabled: 'approvals.user.disabled',
} as const;

export const REMIND_LOCAL_HOUR = 8;
export const VERIFY_LOCAL_HOUR = 1;

export const HOURLY = { pattern: '0 * * * *', tz: 'UTC' } as const;

export const APPROVALS_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
} as const;

export interface UserDisabledJob {
  readonly userId: string;
}

export interface ApprovalsJobSink {
  userDisabled(job: UserDisabledJob): Promise<void>;
}

/** Enqueues approval jobs after the current transaction commits (no sink in the CLI). */
@Injectable()
export class ApprovalsJobs {
  private sink: ApprovalsJobSink | undefined;

  constructor(private readonly db: DbContext) {}

  register(sink: ApprovalsJobSink): void {
    this.sink = sink;
  }

  userDisabled(job: UserDisabledJob): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.userDisabled(job);
    });
  }
}

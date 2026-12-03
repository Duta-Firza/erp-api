import { Injectable } from '@nestjs/common';
import { DbContext } from '../../db/db-context';

/** Queue of the leave module's background work (LEV-03 to LEV-08). */
export const LEAVE_QUEUE = 'leave';

export const LeaveJob = {
  /** Hourly: close, expire and grant for the companies at local 00:00. */
  AccrualTick: 'leave.accrual.tick',
  /** Hourly: warn about expiring carried days in the companies at local 08:00. */
  ExpiryWarn: 'leave.expiry.warn',
  /** Hourly for the companies at local 03:00, or one company's run now (`{ companyId, runId }`). */
  Reconcile: 'leave.reconcile',
} as const;

export const HOURLY = { pattern: '0 * * * *', tz: 'UTC' } as const;

export const LEAVE_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
} as const;

export interface ReconcileJob {
  readonly companyId: string;
  readonly runId: string;
}

/** Where leave jobs go: the BullMQ sink in the API and the worker; nothing in the CLI. */
export interface LeaveJobSink {
  add(name: string, data: object): Promise<void>;
}

/** Enqueues leave jobs after the current transaction commits. */
@Injectable()
export class LeaveJobs {
  private sink: LeaveJobSink | undefined;

  constructor(private readonly db: DbContext) {}

  register(sink: LeaveJobSink): void {
    this.sink = sink;
  }

  reconcile(job: ReconcileJob): Promise<void> {
    return this.enqueue(LeaveJob.Reconcile, job);
  }

  enqueue(name: string, data: object): Promise<void> {
    return this.db.afterCommit(async () => {
      await this.sink?.add(name, data);
    });
  }
}

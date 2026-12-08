import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import {
  type RequestContext,
  runWithContext,
  systemContext,
} from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { employeeImports } from '../../db/schema';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { EmployeeImportRunner, ImportNotReadyError } from './employee-import-runner';
import { IMPORTS_QUEUE, ImportJob, type ImportJobData } from './imports.queue';

/**
 * Runs the employee import jobs (PPL-04), one at a time per worker. A commit runs as the HR user
 * who confirmed the import, so the employees and accounts it creates are attributed to them
 * (`created_by` and the audit actor), as when they add an employee by hand.
 */
@Processor(IMPORTS_QUEUE, { concurrency: 1 })
export class ImportsProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(ImportsProcessor.name);

  constructor(
    private readonly runner: EmployeeImportRunner,
    private readonly db: DbContext,
  ) {
    super();
  }

  async process(job: Job<ImportJobData>): Promise<unknown> {
    const progress = (fraction: number) => job.updateProgress(Math.round(fraction * 100));
    switch (job.name) {
      case ImportJob.Validate:
        return runWithContext(systemContext(job.name), () =>
          this.runner.validate(job.data.companyId, job.data.importId, progress),
        );
      case ImportJob.Commit: {
        const context = await this.commitContext(job.data);
        return runWithContext(context, () =>
          this.runner.commit(job.data.companyId, job.data.importId, progress),
        );
      }
      case ImportJob.Cleanup:
        return runWithContext(systemContext(job.name), () => this.runner.cleanup());
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${IMPORTS_QUEUE}"`);
    }
  }

  /** The confirming user as the actor, or the system when there is none. */
  private async commitContext(data: ImportJobData): Promise<RequestContext> {
    const confirmedBy = await runWithContext(systemContext(ImportJob.Commit), () =>
      this.db.withTenant(data.companyId, async (tx) => {
        const [row] = await tx
          .select({ status: employeeImports.status, confirmedBy: employeeImports.confirmedBy })
          .from(employeeImports)
          .where(
            and(
              eq(employeeImports.companyId, data.companyId),
              eq(employeeImports.id, data.importId),
            ),
          );
        if (row === undefined || row.status === 'validated') {
          // The confirming request has not committed yet: BullMQ retries.
          throw new ImportNotReadyError(data.importId);
        }
        return row.confirmedBy;
      }),
    );
    return confirmedBy === null
      ? systemContext(ImportJob.Commit)
      : {
          ...systemContext(ImportJob.Commit),
          actor: { type: 'user', userId: confirmedBy, sessionId: null },
        };
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<ImportJobData> | undefined, error: Error): Promise<void> {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
    if (
      job !== undefined &&
      job.name !== ImportJob.Cleanup &&
      job.attemptsMade >= (job.opts.attempts ?? 1)
    ) {
      await runWithContext(systemContext(job.name), () =>
        this.runner.fail(job.data.companyId, job.data.importId, 'IMPORT_FAILED'),
      );
    }
  }
}

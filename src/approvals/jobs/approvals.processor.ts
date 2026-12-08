import { InjectQueue, OnWorkerEvent, Processor } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type Job, type Queue, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { APPROVALS_QUEUE, ApprovalsJob, HOURLY } from './approvals-jobs';
import { ApprovalsRuns } from './approvals-runs';

@Processor(APPROVALS_QUEUE)
export class ApprovalsProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(ApprovalsProcessor.name);

  constructor(private readonly runs: ApprovalsRuns) {
    super();
  }

  async process(job: Job<Record<string, unknown>>): Promise<unknown> {
    const companyId = typeof job.data.companyId === 'string' ? job.data.companyId : undefined;
    switch (job.name) {
      case ApprovalsJob.Remind:
        return runWithContext(systemContext(job.name), () =>
          this.runs.remind(new Date(), companyId),
        );
      case ApprovalsJob.VerifyAssignees:
        return runWithContext(systemContext(job.name), () =>
          this.runs.verify(new Date(), companyId),
        );
      case ApprovalsJob.UserDisabled: {
        const userId = job.data.userId;
        if (typeof userId !== 'string') {
          throw new UnrecoverableError('approvals.user.disabled needs a userId');
        }
        return runWithContext(systemContext(job.name), () => this.runs.userDisabled(userId));
      }
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${APPROVALS_QUEUE}"`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

const RETRY_MS = 30_000;

/** Registers the hourly `approvals.remind` and `approvals.assignees.verify` runs. */
@Injectable()
export class ApprovalsJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ApprovalsJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(APPROVALS_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      for (const name of [ApprovalsJob.Remind, ApprovalsJob.VerifyAssignees]) {
        await this.queue.upsertJobScheduler(name, HOURLY, { name, data: {} });
      }
    } catch (error) {
      this.logger.error(
        `Could not schedule the approval jobs, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

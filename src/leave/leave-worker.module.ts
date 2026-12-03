import { InjectQueue } from '@nestjs/bullmq';
import {
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { Queue } from 'bullmq';
import { runWithContext } from '../common/context/request-context';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { LeaveBalanceImportRunner } from './imports/leave-balance-import-runner';
import {
  BALANCE_IMPORT_CLEANUP_SCHEDULE,
  LeaveImportJob,
  type LeaveImportJobData,
} from './imports/leave-import-jobs';
import { LeaveJobHandlers, LeaveJobScheduler, LeaveProcessor } from './jobs/leave.processor';
import { LEAVE_QUEUE } from './jobs/leave-jobs';
import { LeaveQueuesModule } from './jobs/leave-queues.module';
import { LeaveCoreModule } from './leave-core.module';
import {
  LeaveRecountService,
  RECOUNT_JOB,
  type RecountJob,
} from './requests/leave-recount.service';

function importJob(data: Record<string, unknown>): LeaveImportJobData {
  return { companyId: String(data.companyId), importId: String(data.importId) };
}

/** Registers the feature jobs of the leave queue (recounts, opening-balance imports). */
@Injectable()
export class LeaveWorkerJobs implements OnModuleInit {
  constructor(
    private readonly handlers: LeaveJobHandlers,
    private readonly recount: LeaveRecountService,
    private readonly imports: LeaveBalanceImportRunner,
  ) {}

  onModuleInit(): void {
    this.handlers.register(RECOUNT_JOB, (data) => this.recount.run(data as unknown as RecountJob));
    const failImport = async (data: Record<string, unknown>) => {
      const job = importJob(data);
      await this.imports.fail(job.companyId, job.importId, 'IMPORT_FAILED');
    };
    this.handlers.register(
      LeaveImportJob.Validate,
      (data) => {
        const job = importJob(data);
        return this.imports.validate(job.companyId, job.importId);
      },
      failImport,
    );
    this.handlers.register(
      LeaveImportJob.Commit,
      async (data) => {
        const job = importJob(data);
        const context = await this.imports.commitContext(job.companyId, job.importId);
        return runWithContext(context, () => this.imports.commit(job.companyId, job.importId));
      },
      failImport,
    );
    this.handlers.register(LeaveImportJob.Cleanup, () => this.imports.cleanup());
  }
}

const RETRY_MS = 30_000;

/** Registers the daily `leave.imports.cleanup` (03:30 Jakarta time) when the worker starts. */
@Injectable()
export class LeaveImportJobScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(LeaveImportJobScheduler.name);
  private retry: NodeJS.Timeout | undefined;

  constructor(@InjectQueue(LEAVE_QUEUE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.schedule();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.retry);
  }

  async schedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        BALANCE_IMPORT_CLEANUP_SCHEDULE.id,
        BALANCE_IMPORT_CLEANUP_SCHEDULE.repeat,
        { name: LeaveImportJob.Cleanup, data: {} },
      );
    } catch (error) {
      this.logger.error(
        `Could not schedule ${LeaveImportJob.Cleanup}, retrying in ${RETRY_MS / 1000} s: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.retry = setTimeout(() => void this.schedule(), RETRY_MS);
      this.retry.unref();
    }
  }
}

/**
 * The leave part of the worker (LEV-03 on): the tick, the expiry warnings, the reconciliation, the
 * recounts and the opening-balance imports with their daily cleanup.
 */
@Module({
  imports: [LeaveCoreModule, LeaveQueuesModule, OrgCoreModule, PeopleCoreModule],
  providers: [
    LeaveJobHandlers,
    LeaveProcessor,
    LeaveJobScheduler,
    LeaveWorkerJobs,
    LeaveBalanceImportRunner,
    LeaveImportJobScheduler,
  ],
  exports: [LeaveJobHandlers],
})
export class LeaveWorkerModule {}

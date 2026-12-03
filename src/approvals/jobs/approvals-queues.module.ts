import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { withTimeout } from '../../jobs/with-timeout';
import { ApprovalsCoreModule } from '../approvals-core.module';
import {
  APPROVALS_JOB_OPTIONS,
  APPROVALS_QUEUE,
  ApprovalsJob,
  type ApprovalsJobSink,
  ApprovalsJobs,
  type UserDisabledJob,
} from './approvals-jobs';

@Injectable()
export class BullApprovalsJobSink implements ApprovalsJobSink, OnModuleInit {
  constructor(
    private readonly jobs: ApprovalsJobs,
    @InjectQueue(APPROVALS_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this);
  }

  async userDisabled(job: UserDisabledJob): Promise<void> {
    await withTimeout(
      this.queue.add(ApprovalsJob.UserDisabled, job, APPROVALS_JOB_OPTIONS),
      5_000,
      () => new Error(`Timed out queueing ${ApprovalsJob.UserDisabled}`),
    );
  }
}

/** The `approvals` queue for the API and the worker. */
@Module({
  imports: [ApprovalsCoreModule, BullModule.registerQueue({ name: APPROVALS_QUEUE })],
  providers: [BullApprovalsJobSink],
  exports: [BullModule],
})
export class ApprovalsQueuesModule {}

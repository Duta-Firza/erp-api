import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { ApprovalsCoreModule } from './approvals-core.module';
import { ApprovalsJobScheduler, ApprovalsProcessor } from './jobs/approvals.processor';
import { ApprovalsQueuesModule } from './jobs/approvals-queues.module';
import { ApprovalsRuns } from './jobs/approvals-runs';

/** The approvals part of the worker (APR-01): reminders, the safety check, disabled accounts. */
@Module({
  imports: [ApprovalsCoreModule, ApprovalsQueuesModule, OrgCoreModule],
  providers: [ApprovalsRuns, ApprovalsProcessor, ApprovalsJobScheduler],
  exports: [ApprovalsRuns],
})
export class ApprovalsWorkerModule {}

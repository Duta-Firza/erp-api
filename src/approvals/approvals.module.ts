import { Module } from '@nestjs/common';
import { ApprovalsCoreModule } from './approvals-core.module';
import {
  ApprovalFlowsController,
  ApprovalRequestTypesController,
} from './flows/approval-flows.controller';
import {
  ApprovalInboxController,
  MyApprovalsSummaryController,
} from './inbox/approval-inbox.controller';
import { ApprovalsController } from './instances/approvals.controller';
import { ApprovalsQueuesModule } from './jobs/approvals-queues.module';

/** Approvals (APR) for the API: flows, instances and decisions. */
@Module({
  imports: [ApprovalsCoreModule, ApprovalsQueuesModule],
  controllers: [
    ApprovalRequestTypesController,
    ApprovalFlowsController,
    ApprovalInboxController,
    ApprovalsController,
    MyApprovalsSummaryController,
  ],
})
export class ApprovalsModule {}

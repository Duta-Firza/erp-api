import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { ApprovalsHooks } from './approvals-hooks';
import { ApprovalEngineService } from './engine/approval-engine.service';
import { ApprovalNotifier } from './engine/approval-notifications';
import { ApproverDirectory } from './engine/approver-directory';
import { APPROVAL_ENGINE, ApprovalHandlerRegistry } from './engine/contract';
import { ApprovalFlowsService } from './flows/approval-flows.service';
import { ApprovalCapabilities } from './inbox/approval-capabilities';
import { ApprovalInboxService } from './inbox/approval-inbox.service';
import { BulkApprovalService } from './inbox/bulk-approval.service';
import { ApprovalDetailService } from './instances/approval-detail.service';
import { ApprovalViewers } from './instances/approval-viewers';
import { ApprovalsJobs } from './jobs/approvals-jobs';

/**
 * The approval engine without HTTP (APR-01): the `ApprovalEngine` port and the
 * `ApprovalHandlerRegistry` that request modules use, the flows, and the hooks on people and IAM.
 * Every process that changes employments, roles or accounts, or decides requests (API, worker,
 * CLI), imports it, together with the request modules whose handlers it must call.
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule, PeopleCoreModule],
  providers: [
    ApprovalHandlerRegistry,
    ApproverDirectory,
    ApprovalNotifier,
    ApprovalEngineService,
    { provide: APPROVAL_ENGINE, useExisting: ApprovalEngineService },
    ApprovalFlowsService,
    ApprovalDetailService,
    ApprovalViewers,
    ApprovalsJobs,
    ApprovalsHooks,
    ApprovalInboxService,
    BulkApprovalService,
    ApprovalCapabilities,
  ],
  exports: [
    ApprovalHandlerRegistry,
    ApprovalEngineService,
    APPROVAL_ENGINE,
    ApprovalFlowsService,
    ApprovalDetailService,
    ApprovalViewers,
    ApprovalsJobs,
    ApproverDirectory,
    ApprovalInboxService,
    BulkApprovalService,
  ],
})
export class ApprovalsCoreModule {}

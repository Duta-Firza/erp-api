import { Injectable, type OnModuleInit } from '@nestjs/common';
import { CompanyRoleChanges } from '../iam/roles/company-role-changes';
import { UserAccountChanges } from '../iam/users/user-account-changes';
import { EmploymentChanges } from '../people/employment-changes';
import { ApprovalEngineService } from './engine/approval-engine.service';
import { ApprovalsJobs } from './jobs/approvals-jobs';

/**
 * Registers the engine with the people and IAM hooks (APR-01, ADR 0010), in the transaction of
 * the change: a manager, position or role change re-resolves the current step of the company's
 * pending instances; an ended employment cancels the person's pending requests
 * (`requester_left`) and moves their pending steps on; a disabled account queues a job that
 * visits every company.
 */
@Injectable()
export class ApprovalsHooks implements OnModuleInit {
  constructor(
    private readonly employments: EmploymentChanges,
    private readonly roles: CompanyRoleChanges,
    private readonly accounts: UserAccountChanges,
    private readonly engine: ApprovalEngineService,
    private readonly jobs: ApprovalsJobs,
  ) {}

  onModuleInit(): void {
    this.employments.register({
      reportingChanged: async (companyId, change) => {
        await this.engine.reResolveCompany(companyId, change);
      },
      employmentEnded: async (companyId, employeeId) => {
        await this.engine.cancelForRequester(companyId, employeeId);
      },
    });
    this.roles.register({
      rolesChanged: async (companyId) => {
        await this.engine.reResolveCompany(companyId, 'role_changed');
      },
    });
    this.accounts.register({
      userDisabled: (userId) => this.jobs.userDisabled({ userId }),
    });
  }
}

import { Module } from '@nestjs/common';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { AttendanceCoreModule } from '../attendance/attendance-core.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { LeaveCompanyHooks } from './leave-company-hooks';
import { LeaveFacts } from './leave-facts';
import { LeaveSettingsService } from './policies/leave-settings.service';
import { LeaveSetupService } from './types/leave-setup.service';
import { LeaveTypesService } from './types/leave-types.service';

/**
 * Leave (LEV) without HTTP: types, policies, settings and their company hook. Shared by the API,
 * the worker and the CLI; leave depends on attendance, approvals and people, never the reverse.
 */
@Module({
  imports: [
    IamCoreModule,
    OrgCoreModule,
    PeopleCoreModule,
    AttendanceCoreModule,
    ApprovalsCoreModule,
  ],
  providers: [
    LeaveFacts,
    LeaveSetupService,
    LeaveTypesService,
    LeaveSettingsService,
    LeaveCompanyHooks,
  ],
  exports: [LeaveFacts, LeaveSetupService, LeaveTypesService, LeaveSettingsService],
})
export class LeaveCoreModule {}

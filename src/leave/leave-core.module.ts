import { Module } from '@nestjs/common';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { AttendanceCoreModule } from '../attendance/attendance-core.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { LeaveJobs } from './jobs/leave-jobs';
import { LeaveCompanyHooks } from './leave-company-hooks';
import { LeaveFacts } from './leave-facts';
import { LeaveAccrualTick } from './ledger/leave-accrual-tick';
import { LeaveExpiryWarnings } from './ledger/leave-expiry-warnings';
import { LeaveLedgerService } from './ledger/leave-ledger.service';
import { LeaveLedgerViews } from './ledger/leave-ledger-views';
import { LeaveReconciliationService } from './ledger/leave-reconciliation.service';
import { LeaveSettingsService } from './policies/leave-settings.service';
import { LeaveSetupService } from './types/leave-setup.service';
import { LeaveTypesService } from './types/leave-types.service';

const SERVICES = [
  LeaveFacts,
  LeaveSetupService,
  LeaveTypesService,
  LeaveSettingsService,
  LeaveJobs,
  LeaveLedgerService,
  LeaveAccrualTick,
  LeaveReconciliationService,
  LeaveLedgerViews,
  LeaveExpiryWarnings,
];

/**
 * Leave (LEV) without HTTP: types, policies, settings, the ledger and its jobs' logic, and the
 * company hook. Shared by the API, the worker and the CLI; leave depends on attendance, approvals
 * and people, never the reverse.
 */
@Module({
  imports: [
    IamCoreModule,
    OrgCoreModule,
    PeopleCoreModule,
    AttendanceCoreModule,
    ApprovalsCoreModule,
  ],
  providers: [...SERVICES, LeaveCompanyHooks],
  exports: SERVICES,
})
export class LeaveCoreModule {}

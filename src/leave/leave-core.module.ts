import { Module } from '@nestjs/common';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { AttendanceCoreModule } from '../attendance/attendance-core.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { LeaveAdjustmentsService } from './admin/leave-adjustments.service';
import { LeaveAdminViews } from './admin/leave-admin-views';
import { LeaveBulkGrantsService } from './admin/leave-bulk-grants.service';
import { LeaveHrService } from './admin/leave-hr.service';
import { LeaveBalancesService } from './balances/leave-balances.service';
import { LeaveCalendarService } from './calendar/leave-calendar.service';
import { LeaveJobs } from './jobs/leave-jobs';
import { LeaveCompanyHooks } from './leave-company-hooks';
import { LeaveFacts } from './leave-facts';
import { LeaveAccrualTick } from './ledger/leave-accrual-tick';
import { LeaveExpiryWarnings } from './ledger/leave-expiry-warnings';
import { LeaveLedgerService } from './ledger/leave-ledger.service';
import { LeaveLedgerViews } from './ledger/leave-ledger-views';
import { LeaveReconciliationService } from './ledger/leave-reconciliation.service';
import { LeaveSettingsService } from './policies/leave-settings.service';
import { LeaveReportExporter } from './reports/leave-report-exporter';
import { LeaveApprovalHandlers } from './requests/leave-approval-handlers';
import { LeaveAttendanceDays } from './requests/leave-attendance-days';
import { LeaveRecountService } from './requests/leave-recount.service';
import { LeaveRequestChecks } from './requests/leave-request-checks';
import { LeaveRequestEvaluator } from './requests/leave-request-evaluator';
import { LeaveRequestViews } from './requests/leave-request-views';
import { LeaveRequestsService } from './requests/leave-requests.service';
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
  LeaveRequestEvaluator,
  LeaveRequestsService,
  LeaveApprovalHandlers,
  LeaveRecountService,
  LeaveRequestViews,
  LeaveBalancesService,
  LeaveCalendarService,
  LeaveAdminViews,
  LeaveAdjustmentsService,
  LeaveHrService,
  LeaveBulkGrantsService,
  LeaveReportExporter,
];

/**
 * Leave (LEV) without HTTP: types, policies, settings, the ledger and its jobs' logic, requests,
 * balances, the team calendar, HR administration (LEV-08: views, adjustments, recorded and
 * cancelled leave, bulk grants, exports, and its notification types), and the company hook. Shared by the API, the worker and the CLI; leave depends on attendance, approvals
 * and people, never the reverse. Loading it registers the approved leave days with attendance
 * (`LeaveAttendanceDays`, ATT-13), so any process that computes attendance days must import it.
 */
@Module({
  imports: [
    IamCoreModule,
    OrgCoreModule,
    PeopleCoreModule,
    AttendanceCoreModule,
    ApprovalsCoreModule,
  ],
  providers: [...SERVICES, LeaveCompanyHooks, LeaveRequestChecks, LeaveAttendanceDays],
  exports: SERVICES,
})
export class LeaveCoreModule {}

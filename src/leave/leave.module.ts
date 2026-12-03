import { Module } from '@nestjs/common';
import { ApprovalsCoreModule } from '../approvals/approvals-core.module';
import { IamCoreModule } from '../iam/iam-core.module';
import { LeaveAdminController } from './admin/leave-admin.controller';
import { MyLeaveController } from './balances/my-leave.controller';
import { LeaveCalendarController } from './calendar/leave-calendar.controller';
import { LeaveBalanceImportsController } from './imports/leave-balance-imports.controller';
import { LeaveBalanceImportsService } from './imports/leave-balance-imports.service';
import { LeaveQueuesModule } from './jobs/leave-queues.module';
import { LeaveCoreModule } from './leave-core.module';
import { LeaveLedgerController, MyLeaveLedgerController } from './ledger/ledger.controller';
import {
  LeaveCancellationsController,
  LeaveRequestsController,
  MyLeaveTypesController,
} from './requests/leave-requests.controller';
import {
  LeaveSettingsController,
  LeaveTypesController,
  LeaveTypeTemplatesController,
} from './types/leave-types.controller';

/** Leave (LEV) for the API. */
@Module({
  imports: [LeaveCoreModule, LeaveQueuesModule, ApprovalsCoreModule, IamCoreModule],
  controllers: [
    LeaveTypesController,
    LeaveTypeTemplatesController,
    LeaveSettingsController,
    MyLeaveLedgerController,
    LeaveLedgerController,
    MyLeaveTypesController,
    LeaveRequestsController,
    LeaveCancellationsController,
    MyLeaveController,
    LeaveCalendarController,
    LeaveAdminController,
    LeaveBalanceImportsController,
  ],
  providers: [LeaveBalanceImportsService],
})
export class LeaveModule {}

import { Module } from '@nestjs/common';
import { LeaveJobHandlers, LeaveJobScheduler, LeaveProcessor } from './jobs/leave.processor';
import { LeaveQueuesModule } from './jobs/leave-queues.module';
import { LeaveCoreModule } from './leave-core.module';

/** The leave part of the worker (LEV-03 on): the tick, the expiry warnings, the reconciliation. */
@Module({
  imports: [LeaveCoreModule, LeaveQueuesModule],
  providers: [LeaveJobHandlers, LeaveProcessor, LeaveJobScheduler],
  exports: [LeaveJobHandlers],
})
export class LeaveWorkerModule {}

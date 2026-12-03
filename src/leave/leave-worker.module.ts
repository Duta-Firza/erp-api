import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { LeaveJobHandlers, LeaveJobScheduler, LeaveProcessor } from './jobs/leave.processor';
import { LeaveQueuesModule } from './jobs/leave-queues.module';
import { LeaveCoreModule } from './leave-core.module';
import {
  LeaveRecountService,
  RECOUNT_JOB,
  type RecountJob,
} from './requests/leave-recount.service';

/** Registers the feature jobs of the leave queue (recounts, imports). */
@Injectable()
export class LeaveWorkerJobs implements OnModuleInit {
  constructor(
    private readonly handlers: LeaveJobHandlers,
    private readonly recount: LeaveRecountService,
  ) {}

  onModuleInit(): void {
    this.handlers.register(RECOUNT_JOB, (data) => this.recount.run(data as unknown as RecountJob));
  }
}

/** The leave part of the worker (LEV-03 on): the tick, the expiry warnings, the reconciliation. */
@Module({
  imports: [LeaveCoreModule, LeaveQueuesModule],
  providers: [LeaveJobHandlers, LeaveProcessor, LeaveJobScheduler, LeaveWorkerJobs],
  exports: [LeaveJobHandlers],
})
export class LeaveWorkerModule {}

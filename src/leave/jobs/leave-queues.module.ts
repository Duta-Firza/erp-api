import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { withTimeout } from '../../jobs/with-timeout';
import { LeaveCoreModule } from '../leave-core.module';
import { LEAVE_JOB_OPTIONS, LEAVE_QUEUE, type LeaveJobSink, LeaveJobs } from './leave-jobs';

@Injectable()
export class BullLeaveJobSink implements LeaveJobSink, OnModuleInit {
  constructor(
    private readonly jobs: LeaveJobs,
    @InjectQueue(LEAVE_QUEUE) private readonly queue: Queue,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this);
  }

  async add(name: string, data: object): Promise<void> {
    await withTimeout(
      this.queue.add(name, data, LEAVE_JOB_OPTIONS),
      5_000,
      () => new Error(`Timed out queueing ${name}`),
    );
  }
}

/** The `leave` queue for the API and the worker. */
@Module({
  imports: [LeaveCoreModule, BullModule.registerQueue({ name: LEAVE_QUEUE })],
  providers: [BullLeaveJobSink],
  exports: [BullModule],
})
export class LeaveQueuesModule {}

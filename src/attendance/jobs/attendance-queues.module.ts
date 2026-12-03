import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { withTimeout } from '../../jobs/with-timeout';
import { AttendanceCoreModule } from '../attendance-core.module';
import {
  ATTENDANCE_DAYS_QUEUE,
  ATTENDANCE_GEOCODE_QUEUE,
  AttendanceDaysJob,
  type AttendanceJobSink,
  AttendanceJobs,
  type ComputeDayJob,
  type ComputeRangeJob,
  DAY_JOB_OPTIONS,
  GEOCODE_JOB_OPTIONS,
  type GeocodeEventJob,
  GeocodeJob,
} from './attendance-jobs';

/** How long a request waits for Redis when it enqueues after its commit. */
const ENQUEUE_TIMEOUT_MS = 5_000;

/** The BullMQ side of `AttendanceJobs`, registered when the module starts. */
@Injectable()
export class BullAttendanceJobSink implements AttendanceJobSink, OnModuleInit {
  constructor(
    private readonly jobs: AttendanceJobs,
    @InjectQueue(ATTENDANCE_DAYS_QUEUE) private readonly days: Queue,
    @InjectQueue(ATTENDANCE_GEOCODE_QUEUE) private readonly geocoding: Queue,
  ) {}

  onModuleInit(): void {
    this.jobs.register(this);
  }

  async computeDay(job: ComputeDayJob): Promise<void> {
    await this.add(this.days, AttendanceDaysJob.Compute, job);
  }

  async computeRange(job: ComputeRangeJob): Promise<void> {
    await this.add(this.days, AttendanceDaysJob.Range, job);
  }

  async geocode(job: GeocodeEventJob): Promise<void> {
    await this.add(this.geocoding, GeocodeJob.Fill, job, GEOCODE_JOB_OPTIONS);
  }

  private async add(
    queue: Queue,
    name: string,
    data: object,
    options: object = DAY_JOB_OPTIONS,
  ): Promise<void> {
    await withTimeout(
      queue.add(name, data, options),
      ENQUEUE_TIMEOUT_MS,
      () => new Error(`Timed out queueing ${name}`),
    );
  }
}

/**
 * The attendance queues for processes that enqueue jobs (the API and the worker). It registers the
 * BullMQ sink with `AttendanceJobs`.
 */
@Module({
  imports: [
    AttendanceCoreModule,
    BullModule.registerQueue({ name: ATTENDANCE_DAYS_QUEUE }, { name: ATTENDANCE_GEOCODE_QUEUE }),
  ],
  providers: [BullAttendanceJobSink],
  exports: [BullModule],
})
export class AttendanceQueuesModule {}

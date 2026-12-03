import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { AttendanceCoreModule } from './attendance-core.module';
import { AttendanceProcessor } from './jobs/attendance.processor';
import { ATTENDANCE_QUEUE } from './jobs/attendance.queue';
import { AttendanceDaysProcessor } from './jobs/attendance-days.processor';
import { AttendanceDaysJobScheduler } from './jobs/attendance-days-job-scheduler';
import { AttendanceJobScheduler } from './jobs/attendance-job-scheduler';
import { AttendanceQueuesModule } from './jobs/attendance-queues.module';

/**
 * The attendance part of the worker: the hourly `attendance.location.anonymize` (ATT-04) and the
 * `attendance-days` queue (ATT-07: day and range computations, the hourly tick).
 */
@Module({
  imports: [
    AttendanceCoreModule,
    OrgCoreModule,
    AttendanceQueuesModule,
    BullModule.registerQueue({ name: ATTENDANCE_QUEUE }),
  ],
  providers: [
    AttendanceProcessor,
    AttendanceJobScheduler,
    AttendanceDaysProcessor,
    AttendanceDaysJobScheduler,
  ],
})
export class AttendanceWorkerModule {}

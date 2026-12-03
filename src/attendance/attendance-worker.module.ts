import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from './attendance-core.module';
import { AttendanceProcessor } from './jobs/attendance.processor';
import { ATTENDANCE_QUEUE } from './jobs/attendance.queue';
import { AttendanceJobScheduler } from './jobs/attendance-job-scheduler';

/** The attendance part of the worker: the hourly `attendance.location.anonymize` (ATT-04). */
@Module({
  imports: [AttendanceCoreModule, BullModule.registerQueue({ name: ATTENDANCE_QUEUE })],
  providers: [AttendanceProcessor, AttendanceJobScheduler],
})
export class AttendanceWorkerModule {}

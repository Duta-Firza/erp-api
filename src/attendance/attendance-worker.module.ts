import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import type { AppEnv } from '../config/env';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { EmailModule } from '../platform/email/email.module';
import { AttendanceCoreModule } from './attendance-core.module';
import { AttendanceProcessor } from './jobs/attendance.processor';
import { ATTENDANCE_QUEUE } from './jobs/attendance.queue';
import { AttendanceDaysProcessor } from './jobs/attendance-days.processor';
import { AttendanceDaysJobScheduler } from './jobs/attendance-days-job-scheduler';
import { AttendanceJobScheduler } from './jobs/attendance-job-scheduler';
import { AttendanceQueuesModule } from './jobs/attendance-queues.module';
import { geocodeProcessorFor } from './jobs/geocode.processor';
import { ClockOutReminders } from './reminders/clock-out-reminders';

/**
 * The attendance part of the worker: the hourly `attendance.location.anonymize` (ATT-04) and
 * `attendance.geocode.sweep` (ATT-05), the 15-minute `attendance.clockout.remind` (ATT-11, which
 * sends emails), the `attendance-days` queue (ATT-07: day and range computations, the hourly tick)
 * and the rate-limited `attendance-geocode` queue (ATT-05).
 */
@Module({})
export class AttendanceWorkerModule {
  static forRoot(env: Pick<AppEnv, 'GEOCODER_RATE_PER_SECOND'>): DynamicModule {
    return {
      module: AttendanceWorkerModule,
      imports: [
        AttendanceCoreModule,
        OrgCoreModule,
        IamCoreModule,
        PeopleCoreModule,
        EmailModule,
        AttendanceQueuesModule,
        BullModule.registerQueue({ name: ATTENDANCE_QUEUE }),
      ],
      providers: [
        ClockOutReminders,
        AttendanceProcessor,
        AttendanceJobScheduler,
        AttendanceDaysProcessor,
        AttendanceDaysJobScheduler,
        geocodeProcessorFor(env.GEOCODER_RATE_PER_SECOND),
      ],
    };
  }
}

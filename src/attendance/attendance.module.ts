import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from './attendance-core.module';
import { ClockController, MyAttendanceController } from './clock/clock.controller';
import { AttendanceDaysController } from './days/attendance-days.controller';
import { GroupHolidaysController } from './holidays/group-holidays.controller';
import { HolidaysController } from './holidays/holidays.controller';
import { AttendanceQueuesModule } from './jobs/attendance-queues.module';
import { AttendancePolicyController } from './policy/attendance-policy.controller';
import {
  EmployeeSchedulesController,
  EmployeeScheduleViewsController,
  WorkSchedulesController,
} from './schedules/work-schedules.controller';

/**
 * Attendance (ATT) for the API: holidays, work schedules, the policy, clocking in and out, and day
 * recomputation. It enqueues the attendance jobs (`AttendanceQueuesModule`).
 */
@Module({
  imports: [AttendanceCoreModule, AttendanceQueuesModule],
  controllers: [
    GroupHolidaysController,
    HolidaysController,
    WorkSchedulesController,
    EmployeeSchedulesController,
    EmployeeScheduleViewsController,
    AttendancePolicyController,
    MyAttendanceController,
    ClockController,
    AttendanceDaysController,
  ],
  exports: [AttendanceCoreModule],
})
export class AttendanceModule {}

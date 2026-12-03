import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from './attendance-core.module';
import { ClockController, MyAttendanceController } from './clock/clock.controller';
import { GroupHolidaysController } from './holidays/group-holidays.controller';
import { HolidaysController } from './holidays/holidays.controller';
import { AttendancePolicyController } from './policy/attendance-policy.controller';
import {
  EmployeeSchedulesController,
  EmployeeScheduleViewsController,
  WorkSchedulesController,
} from './schedules/work-schedules.controller';

/** Attendance (ATT) for the API: holidays, work schedules, the policy, and clocking in and out. */
@Module({
  imports: [AttendanceCoreModule],
  controllers: [
    GroupHolidaysController,
    HolidaysController,
    WorkSchedulesController,
    EmployeeSchedulesController,
    EmployeeScheduleViewsController,
    AttendancePolicyController,
    MyAttendanceController,
    ClockController,
  ],
  exports: [AttendanceCoreModule],
})
export class AttendanceModule {}

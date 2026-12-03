import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from './attendance-core.module';
import { GroupHolidaysController } from './holidays/group-holidays.controller';
import { HolidaysController } from './holidays/holidays.controller';
import { AttendancePolicyController } from './policy/attendance-policy.controller';
import {
  EmployeeSchedulesController,
  EmployeeScheduleViewsController,
  WorkSchedulesController,
} from './schedules/work-schedules.controller';

/** Attendance (ATT) for the API: holidays, work schedules and the attendance policy. */
@Module({
  imports: [AttendanceCoreModule],
  controllers: [
    GroupHolidaysController,
    HolidaysController,
    WorkSchedulesController,
    EmployeeSchedulesController,
    EmployeeScheduleViewsController,
    AttendancePolicyController,
  ],
  exports: [AttendanceCoreModule],
})
export class AttendanceModule {}

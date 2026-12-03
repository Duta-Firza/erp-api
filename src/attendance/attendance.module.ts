import { Module } from '@nestjs/common';
import { PeopleCoreModule } from '../people/people-core.module';
import { AttendanceCoreModule } from './attendance-core.module';
import { ClockController, MyAttendanceController } from './clock/clock.controller';
import { HrClockOutController } from './clock/hr-clock-out.controller';
import {
  AttendanceCorrectionsController,
  HrAttendanceCorrectionsController,
  MyAttendanceCorrectionsController,
} from './corrections/attendance-corrections.controller';
import { AttendanceDaysController } from './days/attendance-days.controller';
import { GeocodingController, GeocodingRateLimit } from './geocoding/geocoding.controller';
import { GroupHolidaysController } from './holidays/group-holidays.controller';
import { HolidaysController } from './holidays/holidays.controller';
import { AttendanceQueuesModule } from './jobs/attendance-queues.module';
import { MyAttendanceDaysController } from './my/my-attendance-days.controller';
import { AttendancePolicyController } from './policy/attendance-policy.controller';
import { AttendanceReportsController } from './reports/attendance-reports.controller';
import {
  EmployeeSchedulesController,
  EmployeeScheduleViewsController,
  WorkSchedulesController,
} from './schedules/work-schedules.controller';
import { LocationViewAudit } from './team/location-view-audit';
import { TeamAttendanceController } from './team/team-attendance.controller';

/**
 * Attendance (ATT) for the API: holidays, work schedules, the policy, clocking in and out, day
 * recomputation, my attendance, geocoding, the team view, the reports and the corrections (ATT-12). It enqueues the attendance jobs (`AttendanceQueuesModule`).
 */
@Module({
  imports: [AttendanceCoreModule, AttendanceQueuesModule, PeopleCoreModule],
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
    MyAttendanceDaysController,
    GeocodingController,
    TeamAttendanceController,
    AttendanceReportsController,
    HrClockOutController,
    AttendanceCorrectionsController,
    MyAttendanceCorrectionsController,
    HrAttendanceCorrectionsController,
  ],
  providers: [GeocodingRateLimit, LocationViewAudit],
  exports: [AttendanceCoreModule],
})
export class AttendanceModule {}

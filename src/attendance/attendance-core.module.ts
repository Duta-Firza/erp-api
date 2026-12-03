import { Module } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { AttendanceCompanyHooks } from './attendance-company-hooks';
import { WorkCalendarChanges } from './calendar/work-calendar-changes';
import { WorkingCalendar } from './calendar/working-calendar';
import { ClockService } from './clock/clock.service';
import { HrClockOutService } from './clock/hr-clock-out.service';
import { AttendanceDayReader } from './days/attendance-day-reader';
import { AttendanceDaysService } from './days/attendance-days.service';
import { AttendanceRecomputeService } from './days/attendance-recompute.service';
import { GeocodingService } from './geocoding/geocoding.service';
import { REVERSE_GEOCODER, reverseGeocoderFor } from './geocoding/reverse-geocoder';
import { HolidayCalendar } from './holidays/holiday-calendar';
import { HolidaysService } from './holidays/holidays.service';
import { AttendanceJobs } from './jobs/attendance-jobs';
import { LocationAnonymizer } from './jobs/location-anonymizer';
import { LeaveDays } from './leave/leave-days';
import { AttendanceNotificationTypes } from './notifications/attendance-notification-types';
import { AttendancePolicyService } from './policy/attendance-policy.service';
import { AttendanceReportExporter } from './reports/attendance-report-exporter';
import { AttendanceReportsService } from './reports/attendance-reports.service';
import { EmployeeSchedulesService } from './schedules/employee-schedules.service';
import { ScheduleResolver } from './schedules/schedule-resolver';
import { WorkSchedulesService } from './schedules/work-schedules.service';
import { TeamAttendanceService } from './team/team-attendance.service';
import { AttendanceTimezone } from './time/attendance-timezone';

/**
 * Attendance services without HTTP (ATT): shared by the API (`AttendanceModule`), the worker and the
 * CLI. The calendar and schedule resolvers and the policy are shared with later features (ATT-07,
 * LEV-04); leave registers with the `LeaveDays` port (ATT-13). Loading
 * it registers the company hooks (`AttendanceCompanyHooks`): any process that creates companies or
 * changes the work week must import it.
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule, PeopleCoreModule],
  providers: [
    {
      provide: REVERSE_GEOCODER,
      inject: [APP_ENV],
      useFactory: (env: AppEnv) => reverseGeocoderFor(env),
    },
    GeocodingService,
    AttendanceJobs,
    AttendanceTimezone,
    HolidaysService,
    HolidayCalendar,
    WorkSchedulesService,
    EmployeeSchedulesService,
    ScheduleResolver,
    AttendancePolicyService,
    ClockService,
    HrClockOutService,
    LocationAnonymizer,
    AttendanceDaysService,
    AttendanceRecomputeService,
    AttendanceDayReader,
    TeamAttendanceService,
    AttendanceReportsService,
    AttendanceReportExporter,
    AttendanceCompanyHooks,
    AttendanceNotificationTypes,
    WorkCalendarChanges,
    WorkingCalendar,
    LeaveDays,
  ],
  exports: [
    REVERSE_GEOCODER,
    GeocodingService,
    AttendanceJobs,
    AttendanceTimezone,
    HolidaysService,
    HolidayCalendar,
    WorkSchedulesService,
    EmployeeSchedulesService,
    ScheduleResolver,
    AttendancePolicyService,
    ClockService,
    HrClockOutService,
    LocationAnonymizer,
    AttendanceDaysService,
    AttendanceRecomputeService,
    AttendanceDayReader,
    TeamAttendanceService,
    AttendanceReportsService,
    AttendanceReportExporter,
    WorkCalendarChanges,
    WorkingCalendar,
    LeaveDays,
  ],
})
export class AttendanceCoreModule {}

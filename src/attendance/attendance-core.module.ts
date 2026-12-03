import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { OrgCoreModule } from '../org/org-core.module';
import { PeopleCoreModule } from '../people/people-core.module';
import { HolidayCalendar } from './holidays/holiday-calendar';
import { HolidaysService } from './holidays/holidays.service';

/**
 * Attendance services without HTTP (ATT): shared by the API (`AttendanceModule`), the worker and the
 * CLI. The calendar resolver is shared with later features (ATT-07, LEV-04).
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule, PeopleCoreModule],
  providers: [HolidaysService, HolidayCalendar],
  exports: [HolidaysService, HolidayCalendar],
})
export class AttendanceCoreModule {}

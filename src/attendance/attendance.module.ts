import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from './attendance-core.module';
import { GroupHolidaysController } from './holidays/group-holidays.controller';
import { HolidaysController } from './holidays/holidays.controller';

/** Attendance (ATT) for the API: holidays. */
@Module({
  imports: [AttendanceCoreModule],
  controllers: [GroupHolidaysController, HolidaysController],
  exports: [AttendanceCoreModule],
})
export class AttendanceModule {}

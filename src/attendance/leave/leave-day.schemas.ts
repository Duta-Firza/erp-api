import { z } from 'zod';
import { leaveColorSchema } from '../../common/schemas/common.schemas';
import { ATTENDANCE_LEAVE_PORTIONS } from '../../db/schema';
import type { DayLeave } from './leave-days';

export const attendanceLeavePortionSchema = z.enum(ATTENDANCE_LEAVE_PORTIONS).meta({
  id: 'AttendanceLeavePortion',
  description: '`full` (the whole day), `first_half` (morning), `second_half` (afternoon).',
});

export const attendanceDayLeaveSchema = z
  .object({
    requestId: z.uuid().meta({ description: 'The leave request ("Lihat pengajuan cuti").' }),
    leaveTypeName: z.string(),
    leaveTypeColor: leaveColorSchema,
    portion: attendanceLeavePortionSchema,
  })
  .meta({
    id: 'AttendanceDayLeave',
    description:
      'The approved leave of a day (ATT-13). Two half days of different requests show as one ' +
      'full day, named after the morning request.',
  });

export function toAttendanceDayLeave(leave: DayLeave | null) {
  return leave === null
    ? null
    : {
        requestId: leave.requestId,
        leaveTypeName: leave.leaveTypeName,
        leaveTypeColor: leave.leaveTypeColor,
        portion: leave.portion,
      };
}

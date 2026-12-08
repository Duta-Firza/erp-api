import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  calendarDateSchema,
  instantSchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import { ATTENDANCE_DAY_FLAGS, ATTENDANCE_DAY_STATUSES } from '../../db/schema';
import { attendanceEventSchema } from '../clock/clock.schemas';
import { correctionStatusSchema } from '../corrections/correction-status.schema';
import { holidayScopeSchema, holidayTypeSchema } from '../holidays/holiday.schemas';
import { attendanceDayLeaveSchema, toAttendanceDayLeave } from '../leave/leave-day.schemas';
import { scheduleDaySchema, scheduleTypeSchema } from '../schedules/schedule.schemas';
import type { DayView, MonthView } from './attendance-day-reader';

export const attendanceDayStatusSchema = z.enum(ATTENDANCE_DAY_STATUSES).meta({
  id: 'AttendanceDayStatus',
  description:
    '`pending` (expected, not clocked in yet), `open` (clocked in), `present`, `incomplete` ' +
    '(a clock-in never closed), `absent`, `holiday`, `day_off`, `on_leave` (a full day of ' +
    'approved leave, ATT-13).',
});

export const attendanceDayFlagSchema = z.enum(ATTENDANCE_DAY_FLAGS).meta({
  id: 'AttendanceDayFlag',
  description:
    "The flags of a day: its events' flags (see AttendanceEventFlag), plus `clocked_on_leave` " +
    '(clock events on a full day of leave, ATT-13: "Kamu absen pada hari cuti").',
});

export const attendanceDaySchema = z
  .object({
    date: calendarDateSchema,
    timezone: timezoneSchema,
    status: attendanceDayStatusSchema.nullable().meta({
      description:
        'Null for future days and days without a computed row: the plan only (`on_leave` for a ' +
        'full day of approved leave).',
    }),
    expected: z
      .boolean()
      .meta({ description: 'A working day, no holiday, employed, not a full day of leave.' }),
    workingDay: z.boolean().meta({ description: 'The schedule makes it a working day.' }),
    holiday: z
      .object({
        id: z.uuid(),
        name: z.string(),
        type: holidayTypeSchema,
        scope: holidayScopeSchema,
      })
      .nullable(),
    schedule: z
      .object({
        type: scheduleTypeSchema,
        day: scheduleDaySchema,
        breakMinutes: z.number().int(),
        lateGraceMinutes: z.number().int(),
        earlyOutGraceMinutes: z.number().int(),
      })
      .nullable()
      .meta({ description: 'The schedule snapshot of the day ("08:00–17:00").' }),
    firstInAt: instantSchema.nullable(),
    lastOutAt: instantSchema.nullable(),
    presenceMinutes: z.number().int(),
    workedMinutes: z.number().int(),
    lateMinutes: z.number().int(),
    earlyOutMinutes: z.number().int(),
    shortMinutes: z.number().int(),
    eventCount: z.number().int(),
    flags: z.array(attendanceDayFlagSchema).meta({ description: "The union of the day's flags." }),
    leave: attendanceDayLeaveSchema.nullable(),
  })
  .meta({ id: 'AttendanceDay', description: 'One attendance day (ATT-07, ATT-08, ATT-13).' });

export const attendanceMonthSummarySchema = z
  .object({
    presentDays: z.number().int().meta({ description: 'Hadir: present, open and incomplete.' }),
    lateDays: z.number().int(),
    lateMinutes: z.number().int(),
    earlyOutDays: z.number().int(),
    absentDays: z.number().int(),
    incompleteDays: z.number().int(),
    workedMinutes: z.number().int(),
    holidayDays: z.number().int().meta({ description: 'Holidays on working days.' }),
    onLeaveDays: z.number().multipleOf(0.5).meta({
      description: 'Cuti (ATT-13): a full day of leave counts 1, a half day 0.5.',
    }),
  })
  .meta({ id: 'AttendanceMonthSummary', description: 'The month up to today.' });

export const attendanceMonthSchema = z
  .object({
    month: z.string().meta({ example: '2026-12' }),
    timezone: timezoneSchema,
    attendanceStartDate: calendarDateSchema,
    employment: z.object({ joinDate: calendarDateSchema, endDate: calendarDateSchema.nullable() }),
    summary: attendanceMonthSummarySchema,
    days: z.array(attendanceDaySchema).meta({
      description:
        'The days inside the employment, from the start date on (earlier days only with clock ' +
        'events), oldest first.',
    }),
  })
  .meta({ id: 'AttendanceMonth' });

export const attendanceDayDetailSchema = z
  .object({
    day: attendanceDaySchema,
    events: z.array(attendanceEventSchema).meta({
      description: 'Oldest first, voided ones included and marked (ATT-12).',
    }),
    correction: z
      .object({ id: z.uuid(), status: correctionStatusSchema })
      .nullable()
      .meta({
        description:
          'ATT-12: the pending correction of the day ("Koreksi menunggu persetujuan"), else the ' +
          'latest one.',
      }),
    canRequestCorrection: z.boolean().meta({
      description:
        'ATT-12: "Ajukan koreksi" shows: my own day, an active employment, inside the correction ' +
        'window, nothing pending, and attendance.correction.create.',
    }),
  })
  .meta({ id: 'AttendanceDayDetail', description: 'A day with its clock events, oldest first.' });

export const monthQuerySchema = z
  .strictObject({
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM')
      .optional()
      .meta({ description: 'YYYY-MM. Default: the current month in the attendance timezone.' }),
  })
  .meta({ id: 'AttendanceMonthQuery' });

export const dayParamSchema = z.strictObject({ date: calendarDateSchema });

export class AttendanceMonthDto extends createZodDto(attendanceMonthSchema) {}
export class AttendanceDayDetailDto extends createZodDto(attendanceDayDetailSchema) {}
export class MonthQueryDto extends createZodDto(monthQuerySchema) {}
export class DayParamDto extends createZodDto(dayParamSchema) {}

export function toAttendanceDay(day: DayView) {
  return {
    date: day.date,
    timezone: day.timezone,
    status: day.status,
    expected: day.expected,
    workingDay: day.workingDay,
    holiday:
      day.holiday === null
        ? null
        : {
            id: day.holiday.id,
            name: day.holiday.name,
            type: day.holiday.type,
            scope: day.holiday.scope,
          },
    schedule: day.schedule,
    firstInAt: day.firstInAt?.toISOString() ?? null,
    lastOutAt: day.lastOutAt?.toISOString() ?? null,
    presenceMinutes: day.presenceMinutes,
    workedMinutes: day.workedMinutes,
    lateMinutes: day.lateMinutes,
    earlyOutMinutes: day.earlyOutMinutes,
    shortMinutes: day.shortMinutes,
    eventCount: day.eventCount,
    flags: day.flags,
    leave: toAttendanceDayLeave(day.leave),
  };
}

export function toAttendanceMonth(view: MonthView) {
  return {
    month: view.month,
    timezone: view.timezone,
    attendanceStartDate: view.attendanceStartDate,
    employment: view.employment,
    summary: view.summary,
    days: view.days.map(toAttendanceDay),
  };
}

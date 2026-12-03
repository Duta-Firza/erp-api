import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  booleanQuerySchema,
  calendarDateSchema,
  instantSchema,
  searchQuerySchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import { ATTENDANCE_EVENT_FLAGS } from '../../db/schema';
import { DEVICE_KINDS } from '../../iam/sessions/user-agent';
import { departmentRefSchema } from '../../org/departments/department.schemas';
import { workLocationRefSchema } from '../../org/work-locations/work-location.schemas';
import {
  employmentTypeSchema,
  workArrangementSchema,
} from '../../people/employees/employee.schemas';
import {
  attendanceEventFlagSchema,
  attendanceEventSourceSchema,
  clockEventKindSchema,
} from '../clock/clock.schemas';
import {
  attendanceDayFlagSchema,
  attendanceDaySchema,
  attendanceDayStatusSchema,
} from '../days/day-view.schemas';
import { attendanceDayLeaveSchema } from '../leave/leave-day.schemas';
import { EXPORT_FORMATS, REPORT_PAGE_SIZE, REPORT_VIEWS } from './report-rules';

export const reportViewSchema = z.enum(REPORT_VIEWS).meta({
  id: 'AttendanceReportView',
  description:
    '`recap` (per employee), `daily` (per employee and day), `events` (per clock event).',
});

const filterShape = {
  from: calendarDateSchema,
  to: calendarDateSchema.meta({
    description: 'Inclusive. The recap covers at most 3 months, the other views 31 days.',
  }),
  departmentId: z.uuid().optional(),
  workLocationId: z.uuid().optional().meta({ description: "The employee's work location." }),
  employmentType: employmentTypeSchema.optional(),
  workArrangement: workArrangementSchema.optional(),
  q: searchQuerySchema.optional().meta({ description: 'Name or employee number.' }),
};

const pageShape = {
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(REPORT_PAGE_SIZE)
    .meta({
      description: `Page size, 1 to 100 (default ${REPORT_PAGE_SIZE}).`,
    }),
  cursor: paginationQueryShape.cursor,
};

const dayStatusFilter = attendanceDayStatusSchema.optional().meta({
  description: 'Daily view only.',
});

const flagsFilter = z
  .string()
  .max(200)
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== ''),
  )
  .pipe(z.array(z.enum(ATTENDANCE_EVENT_FLAGS)))
  .optional()
  .meta({
    description: 'Events view only. Comma-separated flags; events with any of them.',
    example: 'outside_location,offline',
  });

const includeVoidedFilter = booleanQuerySchema.optional().meta({
  description:
    'Events view only (ATT-12, "Termasuk yang dibatalkan"): `true` also lists the events voided ' +
    'by corrections, marked `voided`. Default `false`.',
});

export const recapReportQuerySchema = z
  .strictObject({ ...filterShape, ...pageShape })
  .meta({ id: 'AttendanceRecapQuery' });

export const dailyReportQuerySchema = z
  .strictObject({ ...filterShape, status: dayStatusFilter, ...pageShape })
  .meta({ id: 'AttendanceDailyReportQuery' });

export const eventsReportQuerySchema = z
  .strictObject({
    ...filterShape,
    flags: flagsFilter,
    includeVoided: includeVoidedFilter,
    ...pageShape,
  })
  .meta({ id: 'AttendanceEventsReportQuery' });

export const exportReportQuerySchema = z
  .strictObject({
    ...filterShape,
    status: dayStatusFilter,
    flags: flagsFilter,
    includeVoided: includeVoidedFilter,
    format: z.enum(EXPORT_FORMATS).meta({ id: 'AttendanceExportFormat' }),
  })
  .meta({ id: 'AttendanceReportExportQuery' });

export const reportViewParamSchema = z.strictObject({ view: reportViewSchema });

export const reportEmployeeSchema = z
  .object({
    employeeId: z.uuid(),
    employeeNo: z.string(),
    fullName: z.string(),
    department: departmentRefSchema.nullable(),
    workLocation: workLocationRefSchema.nullable(),
    employmentType: employmentTypeSchema,
    workArrangement: workArrangementSchema,
    joinDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
  })
  .meta({ id: 'AttendanceReportEmployee' });

export const recapRowSchema = z
  .object({
    employee: reportEmployeeSchema,
    expectedDays: z
      .number()
      .multipleOf(0.5)
      .meta({
        description:
          'Expected working days up to today, in steps of 0.5: a day with a half day of leave ' +
          'counts 0.5, a full day of leave 0 (ATT-13).',
      }),
    presentDays: z.number().int().meta({ description: 'Present, open and incomplete days.' }),
    lateDays: z.number().int(),
    lateMinutes: z.number().int(),
    earlyOutDays: z.number().int(),
    earlyOutMinutes: z.number().int(),
    shortDays: z.number().int().meta({ description: 'Flexible days short of the required time.' }),
    shortMinutes: z.number().int(),
    absentDays: z.number().multipleOf(0.5).meta({
      description: 'In steps of 0.5: an absent day with a half day of leave counts 0.5 (ATT-13).',
    }),
    incompleteDays: z.number().int(),
    holidayDays: z.number().int().meta({ description: 'Observed holidays on working days.' }),
    onLeaveDays: z.number().multipleOf(0.5).meta({
      description: 'Cuti (ATT-13): a full day of approved leave counts 1, a half day 0.5.',
    }),
    workedMinutes: z.number().int(),
    correctedDays: z.number().int().meta({
      description: 'ATT-12: days of the period with an approved correction (self or HR).',
    }),
    flaggedEvents: z
      .object({
        outsideLocation: z.number().int(),
        offline: z.number().int(),
        lowAccuracy: z.number().int(),
      })
      .meta({ description: 'Clock events of the period with these flags.' }),
  })
  .meta({ id: 'AttendanceRecapRow' });

export const reportPlaceSchema = z
  .object({
    nearestLocation: workLocationRefSchema.nullable(),
    withinLocation: z.boolean().nullable(),
    distanceM: z.number().int().nullable(),
    address: z.string().nullable(),
  })
  .meta({
    id: 'AttendanceReportPlace',
    description: 'Where a clock event was made (no coordinates).',
  });

export const dailyRowSchema = z
  .object({
    employee: reportEmployeeSchema,
    date: calendarDateSchema,
    timezone: timezoneSchema,
    status: attendanceDayStatusSchema,
    expected: z.boolean(),
    schedule: attendanceDaySchema.shape.schedule,
    firstInAt: instantSchema.nullable(),
    firstInPlace: reportPlaceSchema.nullable(),
    lastOutAt: instantSchema.nullable(),
    lastOutPlace: reportPlaceSchema.nullable(),
    presenceMinutes: z.number().int(),
    workedMinutes: z.number().int(),
    lateMinutes: z.number().int(),
    earlyOutMinutes: z.number().int(),
    shortMinutes: z.number().int(),
    flags: z.array(attendanceDayFlagSchema),
    leave: attendanceDayLeaveSchema.nullable(),
  })
  .meta({ id: 'AttendanceDailyRow' });

export const eventRowSchema = z
  .object({
    employee: reportEmployeeSchema,
    id: z.uuid(),
    date: calendarDateSchema.meta({ description: 'The attendance day.' }),
    timezone: timezoneSchema,
    kind: clockEventKindSchema,
    occurredAt: instantSchema,
    source: attendanceEventSourceSchema,
    nearestLocation: workLocationRefSchema.nullable(),
    withinLocation: z.boolean().nullable(),
    distanceM: z.number().int().nullable(),
    address: z.string().nullable(),
    accuracyM: z.number().int().nullable(),
    latitude: z
      .number()
      .nullable()
      .meta({ description: 'Null without coordinates or once anonymized.' }),
    longitude: z.number().nullable(),
    anonymized: z.boolean(),
    flags: z.array(attendanceEventFlagSchema),
    note: z.string().nullable(),
    device: z.object({ label: z.string().nullable(), kind: z.enum(DEVICE_KINDS) }).nullable(),
    correctionId: z
      .uuid()
      .nullable()
      .meta({ description: 'ATT-12: the correction that added the event.' }),
    voided: z.boolean().meta({
      description: 'ATT-12: voided by a correction (only with `includeVoided=true`).',
    }),
  })
  .meta({ id: 'AttendanceEventRow' });

export const recapReportSchema = paginatedSchema(recapRowSchema, 'AttendanceRecapReport');
export const dailyReportSchema = paginatedSchema(dailyRowSchema, 'AttendanceDailyReport');
export const eventsReportSchema = paginatedSchema(eventRowSchema, 'AttendanceEventsReport');

export class RecapReportQueryDto extends createZodDto(recapReportQuerySchema) {}
export class DailyReportQueryDto extends createZodDto(dailyReportQuerySchema) {}
export class EventsReportQueryDto extends createZodDto(eventsReportQuerySchema) {}
export class ExportReportQueryDto extends createZodDto(exportReportQuerySchema) {}
export class ReportViewParamDto extends createZodDto(reportViewParamSchema) {}
export class RecapReportDto extends createZodDto(recapReportSchema) {}
export class DailyReportDto extends createZodDto(dailyReportSchema) {}
export class EventsReportDto extends createZodDto(eventsReportSchema) {}

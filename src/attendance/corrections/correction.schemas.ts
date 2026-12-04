import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { approvalSummarySchema } from '../../approvals/approval.schemas';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  calendarDateSchema,
  instantSchema,
  searchQuerySchema,
  timezoneSchema,
} from '../../common/schemas/common.schemas';
import { ATTENDANCE_CORRECTION_ORIGINS } from '../../db/schema';
import { attendanceEventSourceSchema, clockEventKindSchema } from '../clock/clock.schemas';
import { attendanceDayStatusSchema } from '../days/day-view.schemas';
import {
  CORRECTION_REASON_LENGTH,
  MAX_CORRECTION_CHANGES,
  SEQUENCE_PROBLEMS,
} from './correction-rules';
import { correctionStatusSchema } from './correction-status.schema';

const timeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm')
  .meta({ example: '17:00' });

export const correctionOriginSchema = z.enum(ATTENDANCE_CORRECTION_ORIGINS).meta({
  id: 'AttendanceCorrectionOrigin',
  description: '`self` (asked by the employee, through approval) or `hr` (applied directly).',
});

export const sequenceProblemSchema = z.enum(SEQUENCE_PROBLEMS).meta({
  id: 'AttendanceCorrectionSequenceProblem',
  description:
    '`alternation` (in, out, in, out… from an in, ending with an out unless the clock-in is ' +
    'still open), `shift_too_long` (a pair over maxShiftHours), `in_future`, ' +
    '`overlaps_adjacent_day` (before the previous day’s last event or after the next day’s ' +
    'first), `daily_limit` (over 20 events).',
});

const addChangeSchema = z
  .strictObject({
    action: z.literal('add'),
    kind: clockEventKindSchema,
    time: timeOfDaySchema.meta({ description: 'Local time on the corrected day, `HH:mm`.' }),
    nextDay: z.boolean().default(false).meta({
      description: 'A clock-out after midnight: the time is on the next date ("Hari berikutnya").',
    }),
  })
  .refine((change) => !(change.kind === 'in' && change.nextDay), {
    path: ['nextDay'],
    message: 'Only a clock-out can fall on the next date',
  });

const voidChangeSchema = z.strictObject({
  action: z.literal('void'),
  eventId: z.uuid().meta({ description: 'An active clock event of the employee on that day.' }),
});

export const correctionChangeSchema = z
  .discriminatedUnion('action', [addChangeSchema, voidChangeSchema])
  .meta({
    id: 'AttendanceCorrectionChange',
    description:
      '`add` a clock event, or `void` an active one. "Ubah jam" is a void and an add of the same ' +
      'kind; "Hapus" is a void.',
  });

const changesSchema = z
  .array(correctionChangeSchema)
  .max(MAX_CORRECTION_CHANGES)
  .meta({
    description: `1 to ${MAX_CORRECTION_CHANGES} items (none answers CORRECTION_NO_CHANGES).`,
  });

const reasonSchema = z
  .string()
  .trim()
  .min(CORRECTION_REASON_LENGTH.min)
  .max(CORRECTION_REASON_LENGTH.max);

export const correctionPreviewInputSchema = z
  .strictObject({ date: calendarDateSchema, changes: changesSchema })
  .meta({ id: 'AttendanceCorrectionPreviewInput' });

export const submitCorrectionSchema = z
  .strictObject({
    date: calendarDateSchema,
    changes: changesSchema,
    reason: reasonSchema.meta({ description: '10 to 500 characters.' }),
    attachmentFileId: z.uuid().nullable().optional().meta({
      description: 'A completed `request_attachment` upload of mine, optional.',
    }),
  })
  .meta({ id: 'SubmitAttendanceCorrection' });

export const applyCorrectionSchema = z
  .strictObject({
    changes: changesSchema,
    hrNote: reasonSchema.meta({ description: '"Catatan HR", 10 to 500 characters.' }),
  })
  .meta({ id: 'ApplyAttendanceCorrection' });

export const hrCorrectionPreviewInputSchema = z
  .strictObject({ changes: changesSchema })
  .meta({ id: 'HrAttendanceCorrectionPreviewInput' });

export const correctionDayEventSchema = z
  .object({
    id: z.uuid().nullable().meta({ description: 'Null for an addition not applied yet.' }),
    kind: clockEventKindSchema,
    occurredAt: instantSchema,
    source: attendanceEventSourceSchema,
    change: z.enum(['none', 'void', 'add']).meta({
      description: '`void`: struck through by the correction; `add`: added by it.',
    }),
  })
  .meta({ id: 'AttendanceCorrectionDayEvent' });

export const correctionDaySchema = z
  .object({
    status: attendanceDayStatusSchema.nullable(),
    workedMinutes: z.number().int(),
    lateMinutes: z.number().int(),
    events: z.array(correctionDayEventSchema),
  })
  .meta({
    id: 'AttendanceCorrectionDay',
    description: 'The corrected day by the ATT-07 rules ("Tidak lengkap → Hadir · 8 j 0 m").',
  });

export const correctionPreviewSchema = z
  .object({
    date: calendarDateSchema,
    timezone: timezoneSchema,
    before: correctionDaySchema,
    after: correctionDaySchema,
    errors: z.array(z.looseObject({ code: z.string() })).meta({
      description:
        'Every rule the correction breaks, with its members: CORRECTION_DATE_OUT_OF_WINDOW ' +
        '(earliestDate), CORRECTION_PENDING_EXISTS (correctionId), CORRECTION_LIMIT_REACHED ' +
        '(limit), CORRECTION_NO_CHANGES, CORRECTION_EVENT_INVALID (eventId), ' +
        'CORRECTION_SEQUENCE_INVALID (problem, one entry per problem).',
    }),
  })
  .meta({ id: 'AttendanceCorrectionPreview' });

const changeViewSchema = z
  .discriminatedUnion('action', [
    z.object({
      action: z.literal('add'),
      kind: clockEventKindSchema,
      time: z.string(),
      nextDay: z.boolean(),
    }),
    z.object({
      action: z.literal('void'),
      eventId: z.uuid(),
      event: z
        .object({ kind: clockEventKindSchema, occurredAt: instantSchema })
        .nullable()
        .meta({ description: 'The voided event, for "Masuk 08:47 → 08:00".' }),
    }),
  ])
  .meta({ id: 'AttendanceCorrectionChangeView' });

export const correctionSchema = z
  .object({
    id: z.uuid(),
    employee: z.object({ id: z.uuid(), fullName: z.string(), employeeNo: z.string() }),
    date: calendarDateSchema,
    timezone: timezoneSchema,
    changes: z.array(changeViewSchema),
    changeSummary: z.string().meta({
      description: 'In my language, for example "+ Pulang 17:00 · Masuk 08:47 → 08:00".',
    }),
    reason: z.string(),
    status: correctionStatusSchema,
    origin: correctionOriginSchema,
    attachment: z.object({ fileName: z.string(), mimeType: z.string() }).nullable(),
    approval: approvalSummarySchema.nullable().meta({ description: 'Null for HR corrections.' }),
    decidedAt: instantSchema.nullable(),
    decidedBy: z
      .object({ userId: z.uuid(), fullName: z.string() })
      .nullable()
      .meta({ description: 'The final approver or rejecter, or the HR user who applied it.' }),
    decisionNote: z
      .string()
      .nullable()
      .meta({ description: 'The rejection reason, or the HR note of an HR correction.' }),
    appliedAt: instantSchema.nullable(),
    cancelledAt: instantSchema.nullable(),
    createdAt: instantSchema,
  })
  .meta({ id: 'AttendanceCorrection' });

export const correctionDetailSchema = correctionSchema
  .extend({
    before: correctionDaySchema.meta({
      description: 'As previewed at submission; the day just before it was applied once approved.',
    }),
    after: correctionDaySchema,
    can: z.object({
      withdraw: z.boolean().meta({ description: '"Batalkan pengajuan": the requester, pending.' }),
    }),
  })
  .meta({ id: 'AttendanceCorrectionDetail' });

export const correctionListSchema = paginatedSchema(correctionSchema, 'AttendanceCorrectionList');

export const myCorrectionsQuerySchema = z
  .strictObject({
    status: correctionStatusSchema.optional(),
    month: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM')
      .optional()
      .meta({ description: 'The corrected days of a month, `YYYY-MM`.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListMyAttendanceCorrectionsQuery' });

export const correctionsQuerySchema = z
  .strictObject({
    status: correctionStatusSchema.optional(),
    from: calendarDateSchema.optional().meta({
      description: 'The corrected days from this date. Default: 3 months before `to`, plus a day.',
    }),
    to: calendarDateSchema.optional().meta({
      description: 'Up to this date (inclusive), at most 3 months after `from`. Default: today.',
    }),
    departmentId: z.uuid().optional(),
    q: searchQuerySchema.optional().meta({ description: 'Name or employee number.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListAttendanceCorrectionsQuery' });

export const correctionIdParamSchema = z.strictObject({ id: z.uuid() });
export const employeeDayParamSchema = z.strictObject({ id: z.uuid(), date: calendarDateSchema });

export class CorrectionPreviewInputDto extends createZodDto(correctionPreviewInputSchema) {}
export class SubmitCorrectionDto extends createZodDto(submitCorrectionSchema) {}
export class ApplyCorrectionDto extends createZodDto(applyCorrectionSchema) {}
export class HrCorrectionPreviewInputDto extends createZodDto(hrCorrectionPreviewInputSchema) {}
export class CorrectionPreviewDto extends createZodDto(correctionPreviewSchema) {}
export class CorrectionDetailDto extends createZodDto(correctionDetailSchema) {}
export class CorrectionListDto extends createZodDto(correctionListSchema) {}
export class MyCorrectionsQueryDto extends createZodDto(myCorrectionsQuerySchema) {}
export class CorrectionsQueryDto extends createZodDto(correctionsQuerySchema) {}
export class CorrectionIdParamDto extends createZodDto(correctionIdParamSchema) {}
export class EmployeeDayParamDto extends createZodDto(employeeDayParamSchema) {}

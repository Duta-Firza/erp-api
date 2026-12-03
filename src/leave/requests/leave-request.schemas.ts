import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { approvalStatusSchema } from '../../approvals/approval.schemas';
import { calendarDateSchema, instantSchema } from '../../common/schemas/common.schemas';
import {
  ATTACHMENT_MODES,
  ELIGIBLE_GENDERS,
  HALF_DAY_PARTS,
  LEAVE_CANCEL_KINDS,
  LEAVE_COUNTINGS,
  LEAVE_DAY_PORTIONS,
  LEAVE_REQUEST_STATUSES,
  PERIOD_LIMIT_UNITS,
} from '../../db/schema';
import { leaveCategorySchema, leaveColorSchema } from '../types/leave-type.schemas';

export const leaveRequestStatusSchema = z
  .enum(LEAVE_REQUEST_STATUSES)
  .meta({ id: 'LeaveRequestStatus' });

export const myLeaveTypesSchema = z
  .array(
    z.object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      category: leaveCategorySchema,
      color: leaveColorSchema,
      description: z.string().nullable(),
      paid: z.boolean(),
      eligible: z.boolean(),
      eligibleFrom: calendarDateSchema,
      ruleLine: z.string(),
      rules: z.object({
        counting: z.enum(LEAVE_COUNTINGS),
        tracksBalance: z.boolean(),
        allowHalfDay: z.boolean(),
        minNoticeDays: z.int(),
        maxBackdateDays: z.int(),
        maxDaysPerRequest: z.number().nullable(),
        periodLimitDays: z.number().nullable(),
        periodLimitUnit: z.enum(PERIOD_LIMIT_UNITS).nullable(),
        attachmentMode: z.enum(ATTACHMENT_MODES),
        attachmentRequiredFromDays: z.int().nullable(),
        eligibleGender: z.enum(ELIGIBLE_GENDERS),
      }),
    }),
  )
  .meta({ id: 'MyLeaveTypeList' });

const requestShape = {
  leaveTypeId: z.uuid(),
  startDate: calendarDateSchema,
  endDate: calendarDateSchema,
  halfDayPart: z.enum(HALF_DAY_PARTS).nullable().optional(),
};

export const leavePreviewInputSchema = z
  .strictObject(requestShape)
  .meta({ id: 'LeavePreviewInput' });

export const leaveSubmitSchema = z
  .strictObject({
    ...requestShape,
    reason: z.string().trim().min(3).max(500),
    attachmentFileId: z.uuid().nullable().optional(),
    handoverEmployeeId: z.uuid().nullable().optional(),
  })
  .meta({ id: 'SubmitLeaveRequest' });

export const leavePreviewSchema = z
  .object({
    days: z.array(
      z.object({
        date: calendarDateSchema,
        counted: z.boolean(),
        amount: z.number(),
        reason: z.enum([
          'counted',
          'day_off',
          'holiday',
          'outside_employment',
          'before_start_date',
        ]),
        holidayName: z.string().nullable(),
        periodStart: calendarDateSchema,
        attendanceRecorded: z.boolean(),
      }),
    ),
    daysCount: z.number(),
    periods: z.array(
      z.object({
        periodStart: calendarDateSchema,
        periodEnd: calendarDateSchema,
        available: z.number(),
        requested: z.number(),
        after: z.number(),
        projected: z
          .boolean()
          .meta({ description: 'Includes grants not written yet ("perkiraan").' }),
      }),
    ),
    attachment: z.object({ required: z.boolean(), allowed: z.boolean() }),
    warnings: z.array(
      z.object({ code: z.string(), dates: z.array(calendarDateSchema).optional() }),
    ),
    errors: z.array(z.looseObject({ code: z.string() })).meta({
      description: 'The codes that block, with their members (for example `eligibleFrom`).',
    }),
  })
  .meta({ id: 'LeavePreview' });

const approvalSummary = z
  .object({
    id: z.uuid(),
    status: approvalStatusSchema,
    currentStep: z.int().nullable(),
    totalSteps: z.int(),
    pendingApprovers: z.array(z.object({ userId: z.uuid(), fullName: z.string() })),
    needsAssignment: z.boolean(),
  })
  .nullable()
  .meta({ id: 'LeaveApprovalSummary' });

export const leaveCancellationSchema = z
  .object({
    id: z.uuid(),
    leaveRequestId: z.uuid(),
    reason: z.string(),
    status: leaveRequestStatusSchema,
    approval: approvalSummary,
    decidedAt: instantSchema.nullable(),
    decisionNote: z.string().nullable(),
    createdAt: instantSchema,
  })
  .meta({ id: 'LeaveCancellation' });

export const leaveRequestSchema = z
  .object({
    id: z.uuid(),
    employee: z.object({ id: z.uuid(), fullName: z.string() }),
    leaveType: z.object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      color: leaveColorSchema,
      category: leaveCategorySchema,
    }),
    startDate: calendarDateSchema,
    endDate: calendarDateSchema,
    halfDayPart: z.enum(HALF_DAY_PARTS).nullable(),
    daysCount: z.number(),
    reason: z.string(),
    status: leaveRequestStatusSchema,
    origin: z.enum(['self', 'hr']),
    attachment: z.object({ fileName: z.string(), mimeType: z.string() }).nullable(),
    handover: z.object({ employeeId: z.uuid(), fullName: z.string() }).nullable(),
    approval: approvalSummary,
    decidedAt: instantSchema.nullable(),
    decisionNote: z.string().nullable(),
    cancelledAt: instantSchema.nullable(),
    cancelKind: z.enum(LEAVE_CANCEL_KINDS).nullable(),
    cancelReason: z.string().nullable(),
    createdAt: instantSchema,
  })
  .meta({ id: 'LeaveRequest' });

export const leaveRequestDetailSchema = leaveRequestSchema
  .extend({
    days: z.array(
      z.object({
        date: calendarDateSchema,
        portion: z.enum(LEAVE_DAY_PORTIONS),
        amount: z.number(),
        periodStart: calendarDateSchema,
        active: z.boolean(),
        freedReason: z.enum(['recount', 'employment_ended']).nullable(),
      }),
    ),
    periods: z.array(
      z.object({
        periodStart: calendarDateSchema,
        days: z.number().meta({ description: 'Net effect on the balance (negative: taken).' }),
      }),
    ),
    cancellation: leaveCancellationSchema.nullable(),
    can: z.object({
      withdraw: z.boolean(),
      requestCancellation: z.boolean(),
      withdrawCancellation: z.boolean(),
      replaceAttachment: z.boolean(),
      hrCancel: z.boolean(),
    }),
  })
  .meta({ id: 'LeaveRequestDetail' });

export const attachmentInputSchema = z
  .strictObject({ fileId: z.uuid().nullable() })
  .meta({ id: 'LeaveAttachmentInput' });

export const attachmentUrlSchema = z
  .object({ url: z.string(), expiresAt: instantSchema, fileName: z.string(), mimeType: z.string() })
  .meta({ id: 'RequestAttachmentUrl' });

export const cancellationInputSchema = z
  .strictObject({ reason: z.string().trim().min(5).max(500) })
  .meta({ id: 'RequestLeaveCancellation' });

export const idParamSchema = z.strictObject({ id: z.uuid() });

export class MyLeaveTypesDto extends createZodDto(myLeaveTypesSchema) {}
export class LeavePreviewInputDto extends createZodDto(leavePreviewInputSchema) {}
export class LeaveSubmitDto extends createZodDto(leaveSubmitSchema) {}
export class LeavePreviewDto extends createZodDto(leavePreviewSchema) {}
export class LeaveRequestDto extends createZodDto(leaveRequestSchema) {}
export class LeaveRequestDetailDto extends createZodDto(leaveRequestDetailSchema) {}
export class LeaveCancellationDto extends createZodDto(leaveCancellationSchema) {}
export class AttachmentInputDto extends createZodDto(attachmentInputSchema) {}
export class AttachmentUrlDto extends createZodDto(attachmentUrlSchema) {}
export class CancellationInputDto extends createZodDto(cancellationInputSchema) {}
export class RequestIdParamDto extends createZodDto(idParamSchema) {}

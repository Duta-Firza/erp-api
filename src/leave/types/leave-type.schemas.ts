import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  booleanQuerySchema,
  calendarDateSchema,
  instantSchema,
  leaveColorSchema,
} from '../../common/schemas/common.schemas';
import {
  ACCRUAL_METHODS,
  ATTACHMENT_MODES,
  ELIGIBLE_GENDERS,
  EMPLOYMENT_TYPES,
  LEAVE_CATEGORIES,
  LEAVE_COUNTINGS,
  LEAVE_YEAR_BASES,
  PERIOD_LIMIT_UNITS,
} from '../../db/schema';

/** Days in steps of 0.5 (requests) within a range. */
const halfDays = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .refine((value) => Number.isInteger(value * 2), { error: 'Use steps of 0.5 days.' });

export const leaveCategorySchema = z.enum(LEAVE_CATEGORIES).meta({ id: 'LeaveCategory' });

const policyShape = {
  counting: z.enum(LEAVE_COUNTINGS),
  tracksBalance: z.boolean(),
  accrualMethod: z.enum(ACCRUAL_METHODS),
  entitlementDays: halfDays(0.5, 365).nullable(),
  eligibilityMonths: z.int().min(0).max(120),
  milestoneYears: z.int().min(1).max(20).nullable(),
  firstYearProration: z.boolean(),
  carryOverMaxDays: halfDays(0, 365).nullable().meta({ description: 'Null: no limit.' }),
  carryOverExpiryMonths: z.int().min(1).max(24).nullable().meta({ description: 'Null: never.' }),
  negativeLimitDays: halfDays(0, 30),
  allowHalfDay: z.boolean(),
  minNoticeDays: z.int().min(0).max(90),
  maxBackdateDays: z.int().min(0).max(60),
  maxDaysPerRequest: halfDays(0.5, 366).nullable(),
  periodLimitDays: halfDays(0.5, 366).nullable(),
  periodLimitUnit: z.enum(PERIOD_LIMIT_UNITS).nullable(),
  attachmentMode: z.enum(ATTACHMENT_MODES),
  attachmentRequiredFromDays: z.int().min(1).max(366).nullable(),
  eligibleEmploymentTypes: z.array(z.enum(EMPLOYMENT_TYPES)).min(1).max(5),
  eligibleGender: z.enum(ELIGIBLE_GENDERS),
  selfService: z.boolean(),
};

export const leavePolicySchema = z.object(policyShape).meta({ id: 'LeavePolicy' });

export const leavePolicyPatchSchema = z
  .strictObject(policyShape)
  .partial()
  .meta({ id: 'LeavePolicyPatch', description: 'Any policy field; the rest keep their value.' });

export const leaveTypeSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    category: leaveCategorySchema,
    description: z.string().nullable(),
    color: leaveColorSchema,
    paid: z.boolean(),
    templateCode: z.string().nullable(),
    reviewed: z.boolean().meta({ description: 'False: "Belum diverifikasi".' }),
    reviewedAt: instantSchema.nullable(),
    sortOrder: z.int(),
    archived: z.boolean(),
    policy: leavePolicySchema,
    ruleLine: z.string().meta({ description: 'In Indonesian, for example "12 hari/tahun · …".' }),
    pendingRequestCount: z.int(),
    balanceHolderCount: z.int(),
    updatedAt: instantSchema,
  })
  .meta({ id: 'LeaveType' });

export const leaveTypeListSchema = z.array(leaveTypeSchema).meta({ id: 'LeaveTypeList' });

const code = z
  .string()
  .trim()
  .regex(/^[A-Z0-9_]{1,30}$/, { error: 'A–Z, 0–9 and _, at most 30 characters.' });
const name = z.string().trim().min(2).max(80);
const description = z.string().trim().max(500).nullable();

export const createLeaveTypeSchema = z
  .strictObject({
    templateCode: z.string().min(1).max(30).optional().meta({
      description: 'Create from this template; send nothing else.',
    }),
    code: code.optional(),
    name: name.optional(),
    category: leaveCategorySchema.optional(),
    description: description.optional(),
    color: leaveColorSchema.optional(),
    paid: z.boolean().optional(),
    policy: leavePolicyPatchSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.templateCode !== undefined) {
      const extra = Object.keys(value).filter((key) => key !== 'templateCode');
      if (extra.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: [extra[0] ?? 'templateCode'],
          message: 'Send only templateCode.',
        });
      }
      return;
    }
    for (const key of ['code', 'name', 'category', 'color', 'paid'] as const) {
      if (value[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Required for a custom type.' });
      }
    }
  })
  .meta({
    id: 'CreateLeaveType',
    description:
      '`{ templateCode }`, or a custom type: code, name, category, color, paid (required).',
  });

export const updateLeaveTypeSchema = z
  .strictObject({
    code: code.optional(),
    name: name.optional(),
    category: leaveCategorySchema.optional(),
    description: description.optional(),
    color: leaveColorSchema.optional(),
    paid: z.boolean().optional(),
    sortOrder: z.int().min(0).max(1000).optional(),
  })
  .meta({ id: 'UpdateLeaveType' });

export const leaveTypeListQuerySchema = z.strictObject({
  includeArchived: booleanQuerySchema.optional(),
});

export const leaveTypeTemplateListSchema = z
  .array(
    z.object({
      templateCode: z.string(),
      name: z.string(),
      category: leaveCategorySchema,
      summary: z.string(),
      legalBasis: z.string(),
      archivedTypeId: z.uuid().nullable().meta({
        description: 'Set when the company archived this template’s type: offer "Pulihkan".',
      }),
    }),
  )
  .meta({ id: 'LeaveTypeTemplateList' });

export const leaveSettingsSchema = z
  .object({
    leaveYearBasis: z.enum(LEAVE_YEAR_BASES),
    leaveStartDate: calendarDateSchema,
    expiryWarningDays: z.int(),
    cancellationWindowDays: z.int(),
    basisLocked: z.boolean(),
    startDateLocked: z.boolean(),
    openingBalanceRecorded: z.boolean().meta({
      description:
        'LEV-08: an opening balance exists (by hand or imported). "Kelola" shows "Saldo awal belum ' +
        'diisi" while this is false and the start date is less than 60 days old.',
    }),
    updatedAt: instantSchema,
  })
  .meta({ id: 'LeaveSettings' });

export const updateLeaveSettingsSchema = z
  .strictObject({
    leaveYearBasis: z.enum(LEAVE_YEAR_BASES).optional(),
    leaveStartDate: calendarDateSchema.optional(),
    expiryWarningDays: z.int().min(0).max(90).optional(),
    cancellationWindowDays: z.int().min(0).max(90).optional(),
  })
  .meta({ id: 'UpdateLeaveSettings' });

export const idParamSchema = z.strictObject({ id: z.uuid() });

export class LeaveTypeDto extends createZodDto(leaveTypeSchema) {}
export class LeaveTypeListDto extends createZodDto(leaveTypeListSchema) {}
export class CreateLeaveTypeDto extends createZodDto(createLeaveTypeSchema) {}
export class UpdateLeaveTypeDto extends createZodDto(updateLeaveTypeSchema) {}
export class LeavePolicyPatchDto extends createZodDto(leavePolicyPatchSchema) {}
export class LeaveTypeListQueryDto extends createZodDto(leaveTypeListQuerySchema) {}
export class LeaveTypeTemplateListDto extends createZodDto(leaveTypeTemplateListSchema) {}
export class LeaveSettingsDto extends createZodDto(leaveSettingsSchema) {}
export class UpdateLeaveSettingsDto extends createZodDto(updateLeaveSettingsSchema) {}
export class LeaveIdParamDto extends createZodDto(idParamSchema) {}

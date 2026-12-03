import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { calendarDateSchema, instantSchema } from '../common/schemas/common.schemas';
import {
  APPROVAL_ACTIONS,
  APPROVAL_CANCEL_REASONS,
  APPROVAL_REASON_CODES,
  APPROVAL_REQUEST_TYPES,
  APPROVAL_STATUSES,
  ASSIGNEE_SOURCES,
  ASSIGNEE_STATUSES,
} from '../db/schema';
import { MAX_FLOW_STEPS, MAX_MANAGER_LEVEL } from './engine/step-resolution';

export const approvalRequestTypeSchema = z
  .enum(APPROVAL_REQUEST_TYPES)
  .meta({ id: 'ApprovalRequestType', description: '`test_request` exists only in tests.' });

export const approvalStatusSchema = z.enum(APPROVAL_STATUSES).meta({ id: 'ApprovalStatus' });

export const stepResolverSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('direct_manager') }),
    z.strictObject({
      type: z.literal('manager_level_n'),
      level: z.int().min(2).max(MAX_MANAGER_LEVEL),
    }),
    z.strictObject({ type: z.literal('role'), role: z.enum(['hr_admin', 'company_admin']) }),
    z.strictObject({ type: z.literal('position'), positionId: z.uuid() }),
    z.strictObject({ type: z.literal('user'), userId: z.uuid() }),
  ])
  .meta({ id: 'ApprovalStepResolver', description: 'Who approves one step.' });

export const approvalRequestTypesSchema = z
  .array(z.object({ type: approvalRequestTypeSchema, module: z.string() }))
  .meta({ id: 'ApprovalRequestTypeList' });

export const approvalFlowSchema = z
  .object({
    requestType: approvalRequestTypeSchema,
    steps: z.array(
      z.object({
        resolver: stepResolverSchema,
        label: z.string().meta({ description: 'In the caller’s language.' }),
      }),
    ),
    skipRepeatedApprover: z.boolean(),
    isDefault: z.boolean().meta({ description: 'The built-in default is in use ("Bawaan").' }),
    updatedAt: instantSchema.nullable(),
    updatedBy: z.object({ id: z.uuid(), fullName: z.string() }).nullable(),
    warnings: z.array(
      z.object({
        step: z.int(),
        code: z.enum([
          'user_not_member',
          'position_archived',
          'position_unfilled',
          'role_unassigned',
        ]),
      }),
    ),
    references: z.object({
      users: z.array(z.object({ id: z.uuid(), fullName: z.string() })),
      positions: z.array(z.object({ id: z.uuid(), title: z.string(), archived: z.boolean() })),
    }),
  })
  .meta({ id: 'ApprovalFlow' });

export const approvalFlowListSchema = z.array(approvalFlowSchema).meta({ id: 'ApprovalFlowList' });

export const saveApprovalFlowSchema = z
  .strictObject({
    steps: z
      .array(z.strictObject({ resolver: stepResolverSchema }))
      .min(1)
      .max(MAX_FLOW_STEPS),
    skipRepeatedApprover: z.boolean(),
  })
  .meta({ id: 'SaveApprovalFlow' });

export const previewApprovalFlowSchema = z
  .strictObject({
    employeeId: z.uuid(),
    steps: z
      .array(z.strictObject({ resolver: stepResolverSchema }))
      .min(1)
      .max(MAX_FLOW_STEPS)
      .optional(),
    skipRepeatedApprover: z.boolean().optional(),
  })
  .meta({ id: 'PreviewApprovalFlow' });

const approverSchema = z
  .object({ userId: z.uuid(), fullName: z.string(), avatarUrl: z.string().nullable() })
  .meta({ id: 'ApprovalApprover' });

export const approvalFlowPreviewSchema = z
  .object({
    steps: z.array(
      z.object({
        step: z.int(),
        outcome: z.enum(['approvers', 'skip', 'needs_assignment']),
        source: z.enum(['resolver', 'fallback_hr_admin', 'fallback_company_admin']).nullable(),
        skipReason: z.enum(['self', 'already_approved']).nullable(),
        approvers: z.array(approverSchema),
      }),
    ),
  })
  .meta({ id: 'ApprovalFlowPreview' });

export const requestTypeParamSchema = z.strictObject({ requestType: z.string().min(1).max(40) });

export const approvalCardSchema = z
  .object({
    title: z.string(),
    subtitle: z.string().nullable(),
    period: z.object({ from: calendarDateSchema, to: calendarDateSchema }).nullable(),
    link: z.string().meta({ description: 'Company-relative path of the module’s detail page.' }),
    facts: z.array(z.object({ label: z.string(), value: z.string() })).max(6),
    requestStatus: z.string().nullable(),
  })
  .meta({ id: 'ApprovalCard', description: 'From the request module, already translated.' });

export const approvalSummarySchema = z
  .object({
    id: z.uuid(),
    requestType: approvalRequestTypeSchema,
    requestId: z.uuid(),
    status: approvalStatusSchema,
    currentStep: z.int().nullable(),
    totalSteps: z.int(),
    pendingApprovers: z.array(z.object({ userId: z.uuid(), fullName: z.string() })),
    needsAssignment: z.boolean(),
  })
  .meta({ id: 'ApprovalSummary' });

export const personRefSchema = z
  .object({
    userId: z.uuid(),
    employeeId: z.uuid().nullable(),
    fullName: z.string(),
    avatarUrl: z.string().nullable(),
    positionTitle: z.string().nullable(),
  })
  .meta({ id: 'ApprovalPerson' });

export const approvalDetailSchema = z
  .object({
    id: z.uuid(),
    requestType: approvalRequestTypeSchema,
    requestId: z.uuid(),
    status: approvalStatusSchema,
    currentStep: z.int().nullable(),
    totalSteps: z.int(),
    needsAssignment: z.boolean(),
    cancelReason: z.enum(APPROVAL_CANCEL_REASONS).nullable(),
    submittedAt: instantSchema,
    stepStartedAt: instantSchema.nullable(),
    decidedAt: instantSchema.nullable(),
    requester: personRefSchema,
    card: approvalCardSchema,
    steps: z.array(
      z.object({
        step: z.int(),
        resolver: stepResolverSchema,
        status: z.enum(['waiting', 'pending', 'approved', 'rejected', 'skipped', 'cancelled']),
        skipReason: z.enum(APPROVAL_REASON_CODES).nullable(),
        decidedAt: instantSchema.nullable(),
        assignees: z.array(
          z.object({
            userId: z.uuid(),
            fullName: z.string(),
            source: z.enum(ASSIGNEE_SOURCES),
            status: z.enum(ASSIGNEE_STATUSES),
          }),
        ),
      }),
    ),
    history: z.array(
      z
        .object({
          id: z.uuid(),
          action: z.enum(APPROVAL_ACTIONS),
          step: z.int().nullable(),
          actor: z.object({
            type: z.enum(['user', 'system']),
            userId: z.uuid().nullable(),
            fullName: z.string().nullable(),
          }),
          reason: z.string().nullable(),
          reasonCode: z.enum(APPROVAL_REASON_CODES).nullable(),
          metadata: z.record(z.string(), z.unknown()).nullable(),
          actedAt: instantSchema,
        })
        .meta({ id: 'ApprovalHistoryEntry' }),
    ),
    can: z.object({
      approve: z.boolean(),
      reject: z.boolean(),
      withdraw: z.boolean(),
      reassign: z.boolean(),
    }),
  })
  .meta({ id: 'ApprovalDetail' });

export const approveSchema = z
  .strictObject({
    step: z.int().min(1).max(MAX_FLOW_STEPS),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: 'ApproveApproval' });

export const rejectSchema = z
  .strictObject({
    step: z.int().min(1).max(MAX_FLOW_STEPS),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'RejectApproval' });

export const reassignSchema = z
  .strictObject({
    step: z.int().min(1).max(MAX_FLOW_STEPS),
    userIds: z.array(z.uuid()).min(1).max(5),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'ReassignApproval' });

export const approvalIdParamSchema = z.strictObject({ id: z.uuid() });

export class ApprovalRequestTypesDto extends createZodDto(approvalRequestTypesSchema) {}
export class ApprovalFlowDto extends createZodDto(approvalFlowSchema) {}
export class ApprovalFlowListDto extends createZodDto(approvalFlowListSchema) {}
export class SaveApprovalFlowDto extends createZodDto(saveApprovalFlowSchema) {}
export class PreviewApprovalFlowDto extends createZodDto(previewApprovalFlowSchema) {}
export class ApprovalFlowPreviewDto extends createZodDto(approvalFlowPreviewSchema) {}
export class RequestTypeParamDto extends createZodDto(requestTypeParamSchema) {}
export class ApprovalSummaryDto extends createZodDto(approvalSummarySchema) {}
export class ApprovalDetailDto extends createZodDto(approvalDetailSchema) {}
export class ApproveDto extends createZodDto(approveSchema) {}
export class RejectDto extends createZodDto(rejectSchema) {}
export class ReassignDto extends createZodDto(reassignSchema) {}
export class ApprovalIdParamDto extends createZodDto(approvalIdParamSchema) {}

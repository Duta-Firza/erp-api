import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  booleanQuerySchema,
  instantSchema,
  searchQuerySchema,
} from '../../common/schemas/common.schemas';
import {
  approvalCardSchema,
  approvalRequestTypeSchema,
  approvalStatusSchema,
  personRefSchema,
} from '../approval.schemas';
import { MAX_FLOW_STEPS } from '../engine/step-resolution';
import { BULK_APPROVE_LIMIT } from './bulk-approval.service';

export const approvalsSummarySchema = z
  .object({
    pending: z.int().meta({ description: 'My pending steps in this company (the badge).' }),
    byType: z.array(z.object({ requestType: approvalRequestTypeSchema, count: z.int() })),
    canApprove: z.boolean().meta({ description: 'Show the "Persetujuan" tab. Display only.' }),
  })
  .meta({ id: 'ApprovalsSummary' });

export const approvalListItemSchema = z
  .object({
    id: z.uuid(),
    requestType: approvalRequestTypeSchema,
    requestId: z.uuid(),
    status: approvalStatusSchema,
    step: z.int().nullable(),
    totalSteps: z.int(),
    requester: personRefSchema,
    card: approvalCardSchema,
    submittedAt: instantSchema,
    stepStartedAt: instantSchema.nullable(),
    decidedAt: instantSchema.nullable(),
    needsAssignment: z.boolean(),
    pendingApprovers: z.array(z.object({ userId: z.uuid(), fullName: z.string() })),
    myAction: z
      .object({
        action: z.enum(['approve', 'reject']),
        step: z.int(),
        reason: z.string().nullable(),
        actedAt: instantSchema,
      })
      .nullable()
      .meta({ description: 'My decision, in the "Riwayat" view.' }),
  })
  .meta({ id: 'ApprovalListItem' });

export const inboxQuerySchema = z.strictObject({
  view: z.enum(['pending', 'decided']).default('pending'),
  requestType: approvalRequestTypeSchema.optional(),
  q: searchQuerySchema.optional().meta({ description: 'Requester name.' }),
  ...paginationQueryShape,
});

export const mineQuerySchema = z.strictObject({
  requestType: approvalRequestTypeSchema.optional(),
  status: approvalStatusSchema.optional(),
  ...paginationQueryShape,
});

export const allApprovalsQuerySchema = z.strictObject({
  requestType: approvalRequestTypeSchema.optional(),
  status: approvalStatusSchema.optional(),
  requesterEmployeeId: z.uuid().optional(),
  waitingDays: z.coerce.number().int().min(1).max(365).optional().meta({
    description: 'Pending steps waiting longer than this many days ("Menunggu lebih dari 3 hari").',
  }),
  needsAssignment: booleanQuerySchema.optional(),
  ...paginationQueryShape,
});

export const bulkApproveSchema = z
  .strictObject({
    items: z
      .array(z.strictObject({ id: z.uuid(), step: z.int().min(1).max(MAX_FLOW_STEPS) }))
      .min(1)
      .max(BULK_APPROVE_LIMIT),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .meta({ id: 'BulkApprove' });

export const bulkApproveResultSchema = z
  .object({
    results: z.array(
      z.object({
        id: z.uuid(),
        result: z.enum(['approved', 'advanced', 'failed']),
        code: z.string().nullable(),
        detail: z.string().nullable().meta({
          description:
            'Why it failed, in the approver’s language (a module refusal keeps its own).',
        }),
      }),
    ),
  })
  .meta({ id: 'BulkApproveResult' });

export const selfApprovalsSummarySchema = z
  .array(z.object({ companyId: z.uuid(), pending: z.int() }))
  .meta({ id: 'MyApprovalsSummary' });

export class ApprovalsSummaryDto extends createZodDto(approvalsSummarySchema) {}
export class ApprovalListDto extends createZodDto(
  paginatedSchema(approvalListItemSchema, 'ApprovalList'),
) {}
export class InboxQueryDto extends createZodDto(inboxQuerySchema) {}
export class MineQueryDto extends createZodDto(mineQuerySchema) {}
export class AllApprovalsQueryDto extends createZodDto(allApprovalsQuerySchema) {}
export class BulkApproveDto extends createZodDto(bulkApproveSchema) {}
export class BulkApproveResultDto extends createZodDto(bulkApproveResultSchema) {}
export class SelfApprovalsSummaryDto extends createZodDto(selfApprovalsSummarySchema) {}

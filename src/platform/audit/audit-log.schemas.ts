import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema } from '../../common/schemas/common.schemas';
import { AUDIT_ACTOR_TYPES, COMPANY_STATUSES } from '../../db/schema';

const snakeName = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(64);

export const auditLogEntrySchema = z
  .object({
    id: z.uuid(),
    occurredAt: instantSchema,
    actorType: z.enum(AUDIT_ACTOR_TYPES),
    actor: z
      .object({ id: z.uuid(), fullName: z.string(), email: z.string() })
      .nullable()
      .meta({ description: 'The user (current name), or null for jobs and the CLI.' }),
    company: z
      .object({
        id: z.uuid(),
        code: z.string(),
        displayName: z.string(),
        status: z.enum(COMPANY_STATUSES),
      })
      .nullable()
      .meta({ description: 'Null for group-level entries.' }),
    entityType: z.string().meta({ description: 'i18n key: audit.entity.<entityType>' }),
    entityId: z.string().nullable(),
    action: z.string().meta({ description: 'i18n key: audit.action.<action>' }),
    changes: z
      .record(z.string(), z.unknown())
      .nullable()
      .meta({
        description:
          'Updates: { field: { from, to } } with only the changed fields. Creates: the created ' +
          'values. Sensitive values appear as "[redacted]".',
      }),
    metadata: z.record(z.string(), z.unknown()).nullable(),
    requestId: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
  })
  .meta({ id: 'AuditLogEntry' });

export const auditLogListSchema = paginatedSchema(auditLogEntrySchema, 'AuditLogList');

const filterShape = {
  from: z.iso.datetime({ offset: true }).optional().meta({
    description: 'Inclusive. Defaults to 30 days before `to`. The range may span at most 1 year.',
  }),
  to: z.iso
    .datetime({ offset: true })
    .optional()
    .meta({ description: 'Exclusive. Defaults to now.' }),
  actorUserId: z.uuid().optional(),
  entityType: snakeName.optional(),
  action: snakeName.optional(),
  ...paginationQueryShape,
};

export const listAuditLogsQuerySchema = z
  .strictObject(filterShape)
  .meta({ id: 'ListAuditLogsQuery' });

export const listGroupAuditLogsQuerySchema = z
  .strictObject({
    ...filterShape,
    companyId: z
      .union([z.uuid(), z.literal('none')])
      .optional()
      .meta({
        description: 'A company ID, or `none` for group-level entries only.',
      }),
  })
  .meta({ id: 'ListGroupAuditLogsQuery' });

export const auditLogIdParamSchema = z.strictObject({ id: z.uuid() });

export class AuditLogEntryDto extends createZodDto(auditLogEntrySchema) {}
export class AuditLogListDto extends createZodDto(auditLogListSchema) {}
export class ListAuditLogsQueryDto extends createZodDto(listAuditLogsQuerySchema) {}
export class ListGroupAuditLogsQueryDto extends createZodDto(listGroupAuditLogsQuerySchema) {}
export class AuditLogIdParamDto extends createZodDto(auditLogIdParamSchema) {}

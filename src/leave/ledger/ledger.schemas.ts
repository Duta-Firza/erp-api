import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { calendarDateSchema, instantSchema } from '../../common/schemas/common.schemas';
import { LEDGER_ENTRY_TYPES, LEDGER_REASON_CODES } from '../../db/schema';

export const leaveLedgerSchema = z
  .object({
    period: z.object({ start: calendarDateSchema, end: calendarDateSchema }),
    entries: z.array(
      z.object({
        id: z.uuid(),
        entryType: z.enum(LEDGER_ENTRY_TYPES),
        days: z.number(),
        effectiveDate: calendarDateSchema,
        expiresOn: calendarDateSchema.nullable(),
        label: z
          .string()
          .meta({ description: 'In the caller’s language, for example "Hak cuti 2027".' }),
        reasonCode: z.enum(LEDGER_REASON_CODES).nullable(),
        note: z.string().nullable(),
        leaveRequestId: z.uuid().nullable(),
        runningBalance: z.number(),
      }),
    ),
  })
  .meta({ id: 'LeaveLedger', description: 'One leave year of one type, oldest first.' });

export const leaveLedgerQuerySchema = z.strictObject({
  leaveTypeId: z.uuid(),
  periodStart: calendarDateSchema.optional().meta({
    description: 'Any date of the leave year; defaults to the current one.',
  }),
});

const reconciliationRun = z.object({
  id: z.uuid(),
  trigger: z.enum(['schedule', 'manual', 'cli']),
  status: z.enum(['running', 'completed', 'failed']),
  startedAt: instantSchema,
  finishedAt: instantSchema.nullable(),
  checkedCount: z.int(),
  issueCount: z.int(),
  errorCount: z.int(),
  issues: z.array(
    z.object({
      code: z.string(),
      severity: z.enum(['error', 'warning']),
      employeeId: z.uuid().nullable(),
      leaveTypeId: z.uuid().nullable(),
      periodStart: calendarDateSchema.nullable(),
      detail: z.string(),
    }),
  ),
});

export const reconciliationRunSchema = z
  .object({
    latest: reconciliationRun.nullable().meta({ description: 'Null before the first run.' }),
  })
  .meta({ id: 'LeaveReconciliationLatest', description: 'The latest run of the company.' });

export const reconciliationStartedSchema = z
  .object({ runId: z.uuid() })
  .meta({ id: 'LeaveReconciliationStarted' });

export const employeeIdParamSchema = z.strictObject({ id: z.uuid() });

export class LeaveLedgerDto extends createZodDto(leaveLedgerSchema) {}
export class LeaveLedgerQueryDto extends createZodDto(leaveLedgerQuerySchema) {}
export class ReconciliationRunDto extends createZodDto(reconciliationRunSchema) {}
export class ReconciliationStartedDto extends createZodDto(reconciliationStartedSchema) {}
export class EmployeeIdParamDto extends createZodDto(employeeIdParamSchema) {}

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { SHEET_FORMATS } from '../../common/export/sheet-export';
import { paginationQueryShape } from '../../common/pagination/cursor';
import {
  calendarDateSchema,
  instantSchema,
  searchQuerySchema,
} from '../../common/schemas/common.schemas';
import { BULK_GRANT_MODES, LEDGER_ENTRY_TYPES, LEDGER_REASON_CODES } from '../../db/schema';
import { departmentRefSchema } from '../../org/departments/department.schemas';
import { workLocationRefSchema } from '../../org/work-locations/work-location.schemas';
import {
  employmentStatusSchema,
  employmentTypeSchema,
} from '../../people/employees/employee.schemas';
import { leaveBalanceSchema, leaveTypeRefSchema } from '../balances/balance.schemas';
import { leaveRequestStatusSchema, leaveSubmitSchema } from '../requests/leave-request.schemas';
import {
  ADJUSTMENT_REASON_CODES,
  BULK_GRANT_SKIP_REASONS,
  isHalfStep,
  MAX_ADJUSTMENT_DAYS,
  MAX_BULK_GRANT_EMPLOYEES,
} from './admin-rules';

/** Rows per page of the HR views (LEV-08). */
export const ADMIN_PAGE_SIZE = 50;

const pageShape = {
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(ADMIN_PAGE_SIZE)
    .meta({ description: `Page size, 1 to 100 (default ${ADMIN_PAGE_SIZE}).` }),
  cursor: paginationQueryShape.cursor,
};

const periodShape = {
  from: calendarDateSchema,
  to: calendarDateSchema.meta({ description: 'Inclusive; at most 12 months after `from`.' }),
};

const q = searchQuerySchema.optional().meta({ description: 'Name or employee number.' });

export const leaveOriginSchema = z
  .enum(['self', 'hr'])
  .meta({ id: 'LeaveRequestOrigin', description: 'self (through approval) or hr (recorded).' });

export const ledgerEntryTypeSchema = z.enum(LEDGER_ENTRY_TYPES).meta({ id: 'LedgerEntryType' });
export const ledgerReasonCodeSchema = z.enum(LEDGER_REASON_CODES).meta({ id: 'LedgerReasonCode' });

export const leaveAdminEmployeeSchema = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    fullName: z.string(),
    department: departmentRefSchema.nullable(),
    workLocation: workLocationRefSchema.nullable(),
    employmentType: employmentTypeSchema,
    status: employmentStatusSchema,
    joinDate: calendarDateSchema,
    endDate: calendarDateSchema.nullable(),
  })
  .meta({ id: 'LeaveAdminEmployee', description: 'An employment, as the HR leave views list it.' });

// --- Saldo ---------------------------------------------------------------------------------------

const balanceFilterShape = {
  leaveTypeId: z.uuid().optional().meta({
    description: 'A tracked type; defaults to ANNUAL (else the first active tracked type).',
  }),
  periodStart: calendarDateSchema.optional().meta({
    description:
      "Any date of the leave year (each employee's year containing it); defaults to each " +
      "employee's current year. Ended employments always show the year of their end date.",
  }),
  departmentId: z.uuid().optional(),
  workLocationId: z.uuid().optional(),
  employmentType: employmentTypeSchema.optional(),
  employmentStatus: employmentStatusSchema.optional().meta({
    description: 'active (default) or ended ("Berakhir": the final balances, for the payout).',
  }),
  q,
};

export const balanceOverviewQuerySchema = z
  .strictObject({ ...balanceFilterShape, ...pageShape })
  .meta({ id: 'LeaveBalanceOverviewQuery' });

export const balanceOverviewRowSchema = z
  .object({
    employee: leaveAdminEmployeeSchema,
    final: z.boolean().meta({
      description: 'An ended employment: the balance at its end date ("Saldo akhir").',
    }),
    balance: leaveBalanceSchema,
  })
  .meta({ id: 'LeaveBalanceOverviewRow' });

export const balanceOverviewPageSchema = z
  .object({
    leaveType: leaveTypeRefSchema,
    data: z.array(balanceOverviewRowSchema),
    nextCursor: z.string().nullable().meta({ description: 'Null on the last page.' }),
  })
  .meta({ id: 'LeaveBalanceOverviewPage' });

// --- Pengajuan -----------------------------------------------------------------------------------

const requestFilterShape = {
  status: leaveRequestStatusSchema.optional(),
  leaveTypeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  origin: leaveOriginSchema.optional(),
  employeeId: z.uuid().optional(),
  q,
};

export const hrLeaveRequestsQuerySchema = z
  .strictObject({ ...periodShape, ...requestFilterShape, ...pageShape })
  .meta({
    id: 'LeaveRequestListQuery',
    description: 'Requests overlapping the period, newest first.',
  });

// --- Mutasi --------------------------------------------------------------------------------------

const ledgerFilterShape = {
  entryType: ledgerEntryTypeSchema.optional(),
  leaveTypeId: z.uuid().optional(),
  departmentId: z.uuid().optional(),
  q,
};

export const ledgerListQuerySchema = z
  .strictObject({ ...periodShape, ...ledgerFilterShape, ...pageShape })
  .meta({ id: 'LeaveLedgerListQuery', description: 'By effective date, newest first.' });

export const ledgerListRowSchema = z
  .object({
    id: z.uuid(),
    employee: z.object({
      id: z.uuid(),
      employeeNo: z.string(),
      fullName: z.string(),
      department: departmentRefSchema.nullable(),
    }),
    leaveType: leaveTypeRefSchema,
    period: z.object({ start: calendarDateSchema, end: calendarDateSchema }),
    entryType: ledgerEntryTypeSchema,
    days: z.number(),
    effectiveDate: calendarDateSchema,
    expiresOn: calendarDateSchema.nullable(),
    reasonCode: ledgerReasonCodeSchema.nullable(),
    note: z.string().nullable(),
    label: z.string().meta({ description: 'In the caller’s language, as the ledger lists.' }),
    leaveRequestId: z.uuid().nullable(),
    bulkGrantId: z.uuid().nullable(),
    balanceImportId: z.uuid().nullable(),
    createdAt: instantSchema,
    createdBy: z
      .object({ id: z.uuid(), fullName: z.string() })
      .nullable()
      .meta({ description: 'Null for jobs.' }),
  })
  .meta({ id: 'LeaveLedgerListRow' });

export const ledgerListPageSchema = z
  .object({
    data: z.array(ledgerListRowSchema),
    nextCursor: z.string().nullable().meta({ description: 'Null on the last page.' }),
  })
  .meta({ id: 'LeaveLedgerListPage' });

// --- Adjustments ---------------------------------------------------------------------------------

const halfDays = (max: number) =>
  z
    .number()
    .min(-max)
    .max(max)
    .refine((value) => isHalfStep(value), { error: 'Use steps of 0.5 days.' });

export const createAdjustmentSchema = z
  .strictObject({
    leaveTypeId: z.uuid(),
    periodStart: calendarDateSchema.meta({
      description:
        "Any date of the leave year: the employee's current or next one; for an ended " +
        'employment, the year of its end date.',
    }),
    days: halfDays(MAX_ADJUSTMENT_DAYS)
      .refine((value) => value !== 0, { error: 'Not 0.' })
      .meta({ description: 'Signed, in steps of 0.5, not 0, at most 365 either way.' }),
    reasonCode: z.enum(ADJUSTMENT_REASON_CODES).meta({
      id: 'LeaveAdjustmentReasonCode',
      description: 'An ended employment takes payout or correction only.',
    }),
    note: z.string().trim().min(10).max(500),
  })
  .meta({ id: 'CreateLeaveAdjustment' });

export const ledgerEntrySchema = z
  .object({
    id: z.uuid(),
    employeeId: z.uuid(),
    leaveTypeId: z.uuid(),
    period: z.object({ start: calendarDateSchema, end: calendarDateSchema }),
    entryType: ledgerEntryTypeSchema,
    days: z.number(),
    effectiveDate: calendarDateSchema,
    reasonCode: ledgerReasonCodeSchema.nullable(),
    note: z.string().nullable(),
    createdAt: instantSchema,
  })
  .meta({ id: 'LeaveLedgerEntry' });

export const adjustmentResultSchema = z
  .object({
    entry: ledgerEntrySchema,
    balance: leaveBalanceSchema.meta({ description: 'The leave year after the adjustment.' }),
  })
  .meta({ id: 'LeaveAdjustmentResult' });

// --- HR-recorded leave and cancellation ----------------------------------------------------------

export const recordLeaveSchema = z
  .strictObject({
    ...leaveSubmitSchema.shape,
    hrNote: z.string().trim().min(3).max(500).meta({ description: '"Catatan HR".' }),
  })
  .meta({ id: 'RecordLeaveRequest' });

export const hrCancelSchema = z
  .strictObject({ reason: z.string().trim().min(5).max(500) })
  .meta({ id: 'HrCancelLeaveRequest' });

// --- Bulk grants ---------------------------------------------------------------------------------

const bulkShape = {
  leaveTypeId: z.uuid(),
  periodStart: calendarDateSchema.meta({
    description: "Any date of the leave year (each employee's year containing it).",
  }),
  mode: z.enum(BULK_GRANT_MODES).meta({
    id: 'LeaveBulkGrantMode',
    description:
      'policy ("Sesuai kebijakan": the grants the accrual tick would write in the year, with its ' +
      'keys) or fixed ("Jumlah tetap": an extra_grant adjustment of `days`).',
  }),
  days: z
    .number()
    .min(0.5)
    .max(MAX_ADJUSTMENT_DAYS)
    .refine((value) => isHalfStep(value), { error: 'Use steps of 0.5 days.' })
    .nullable()
    .optional()
    .meta({ description: 'Fixed mode only: more than 0, steps of 0.5, at most 365.' }),
  employeeIds: z
    .array(z.uuid())
    .min(1)
    .max(MAX_BULK_GRANT_EMPLOYEES)
    .optional()
    .meta({ description: 'A picker; leave out with departmentId for all active employees.' }),
  departmentId: z.uuid().optional().meta({ description: 'The active employees of a department.' }),
};

type BulkShape = {
  mode: 'policy' | 'fixed';
  days?: number | null | undefined;
  employeeIds?: string[] | undefined;
  departmentId?: string | undefined;
};

function checkBulk(value: BulkShape, ctx: z.RefinementCtx): void {
  if (value.mode === 'fixed' && (value.days === undefined || value.days === null)) {
    ctx.addIssue({ code: 'custom', path: ['days'], message: 'Fixed mode needs the days.' });
  }
  if (value.mode === 'policy' && value.days !== undefined && value.days !== null) {
    ctx.addIssue({ code: 'custom', path: ['days'], message: 'Policy mode takes no days.' });
  }
  if (value.employeeIds !== undefined && value.departmentId !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['departmentId'],
      message: 'Choose employees or a department, not both.',
    });
  }
}

export const bulkGrantPreviewInputSchema = z
  .strictObject(bulkShape)
  .superRefine(checkBulk)
  .meta({ id: 'LeaveBulkGrantPreviewInput' });

export const bulkGrantInputSchema = z
  .strictObject({ ...bulkShape, note: z.string().trim().min(10).max(500) })
  .superRefine(checkBulk)
  .meta({ id: 'CreateLeaveBulkGrant' });

export const bulkGrantPreviewSchema = z
  .object({
    items: z.array(
      z.object({
        employeeId: z.uuid(),
        employeeNo: z.string(),
        fullName: z.string(),
        period: z.object({ start: calendarDateSchema, end: calendarDateSchema }),
        days: z.number().nullable().meta({ description: 'Null when skipped.' }),
        skipReason: z.enum(BULK_GRANT_SKIP_REASONS).nullable().meta({
          id: 'LeaveBulkGrantSkipReason',
          description:
            'not_eligible, already_granted (policy mode), employment_ended or before_start_date.',
        }),
      }),
    ),
    granted: z.int(),
    skipped: z.int(),
  })
  .meta({ id: 'LeaveBulkGrantPreview', description: 'By name.' });

export const bulkGrantResultSchema = z
  .object({ id: z.uuid(), granted: z.int(), skipped: z.int() })
  .meta({ id: 'LeaveBulkGrantResult' });

// --- Exports -------------------------------------------------------------------------------------

export const LEAVE_REPORT_VIEWS = ['balances', 'requests', 'ledger'] as const;
export type LeaveReportView = (typeof LEAVE_REPORT_VIEWS)[number];

export const leaveReportViewParamSchema = z.strictObject({
  view: z.enum(LEAVE_REPORT_VIEWS).meta({
    id: 'LeaveReportView',
    description: 'balances ("Saldo"), requests ("Pengajuan") or ledger ("Mutasi").',
  }),
});

export const leaveReportExportQuerySchema = z
  .strictObject({
    format: z.enum(SHEET_FORMATS).default('xlsx').meta({ id: 'LeaveExportFormat' }),
    ...balanceFilterShape,
    status: leaveRequestStatusSchema.optional().meta({ description: 'requests only.' }),
    origin: leaveOriginSchema.optional().meta({ description: 'requests only.' }),
    employeeId: z.uuid().optional().meta({ description: 'requests only.' }),
    entryType: ledgerEntryTypeSchema.optional().meta({ description: 'ledger only.' }),
    from: calendarDateSchema.optional().meta({ description: 'requests and ledger: required.' }),
    to: calendarDateSchema.optional().meta({
      description: 'requests and ledger: required, at most 12 months after `from`.',
    }),
  })
  .meta({
    id: 'LeaveReportExportQuery',
    description: "The view's filters; the others are ignored.",
  });

export const employeeParamSchema = z.strictObject({ id: z.uuid() });

export class BalanceOverviewQueryDto extends createZodDto(balanceOverviewQuerySchema) {}
export class BalanceOverviewPageDto extends createZodDto(balanceOverviewPageSchema) {}
export class HrLeaveRequestsQueryDto extends createZodDto(hrLeaveRequestsQuerySchema) {}
export class LedgerListQueryDto extends createZodDto(ledgerListQuerySchema) {}
export class LedgerListPageDto extends createZodDto(ledgerListPageSchema) {}
export class CreateAdjustmentDto extends createZodDto(createAdjustmentSchema) {}
export class AdjustmentResultDto extends createZodDto(adjustmentResultSchema) {}
export class RecordLeaveDto extends createZodDto(recordLeaveSchema) {}
export class HrCancelDto extends createZodDto(hrCancelSchema) {}
export class BulkGrantPreviewInputDto extends createZodDto(bulkGrantPreviewInputSchema) {}
export class BulkGrantInputDto extends createZodDto(bulkGrantInputSchema) {}
export class BulkGrantPreviewDto extends createZodDto(bulkGrantPreviewSchema) {}
export class BulkGrantResultDto extends createZodDto(bulkGrantResultSchema) {}
export class LeaveReportViewParamDto extends createZodDto(leaveReportViewParamSchema) {}
export class LeaveReportExportQueryDto extends createZodDto(leaveReportExportQuerySchema) {}
export class AdminEmployeeParamDto extends createZodDto(employeeParamSchema) {}

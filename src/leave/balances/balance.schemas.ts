import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { calendarDateSchema, leaveColorSchema } from '../../common/schemas/common.schemas';
import { leaveRequestSchema, leaveRequestStatusSchema } from '../requests/leave-request.schemas';
import { leaveCategorySchema } from '../types/leave-type.schemas';

const leaveYearSchema = z.object({ start: calendarDateSchema, end: calendarDateSchema });

export const leaveTypeRefSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    color: leaveColorSchema,
    category: leaveCategorySchema,
  })
  .meta({ id: 'LeaveTypeRef' });

const days = (description: string) => z.number().meta({ description });

export const leaveBalanceSchema = z
  .object({
    leaveType: leaveTypeRefSchema,
    period: leaveYearSchema,
    entitled: days('Hak: the grants and accruals of the year.'),
    carriedIn: days(
      'Terbawa: carried in from the previous year (negative for a debt moved in full).',
    ),
    carriedExpiresOn: calendarDateSchema.nullable().meta({
      description: 'The last day the carried days can be used; null if they never expire.',
    }),
    expiringDays: days(
      'Carried days that will expire on carriedExpiresOn, when that is within the expiry warning ' +
        'window (leave settings); carried days are used first.',
    ),
    used: days('Terpakai: approved leave taken up to today.'),
    scheduled: days('Terjadwal: approved leave after today.'),
    pending: days('Menunggu: the days of pending requests.'),
    adjusted: days('Penyesuaian: HR adjustments and the opening balance, either sign.'),
    expired: days('Hangus: days expired in the year.'),
    carriedOut: days('Carried into the next year when this one closed (0 until it ends).'),
    balance: days(
      'Saldo: the sum of the ledger, entitled + carriedIn − carriedOut + adjusted − expired − ' +
        'used − scheduled.',
    ),
    available: days('Tersedia: the balance minus pending.'),
    eligibleFrom: calendarDateSchema.meta({
      description: 'The eligibility date ("Berhak mulai").',
    }),
    nextGrant: z
      .object({ date: calendarDateSchema, days: z.number() })
      .nullable()
      .meta({ description: 'The next grant, accrual or milestone the policy gives after today.' }),
    nextPeriodScheduled: days('Approved leave already in the next leave year ("Tahun depan").'),
  })
  .meta({ id: 'LeaveBalance', description: 'One leave year of one tracked type (LEV-06).' });

export const myLeaveBalancesSchema = z.array(leaveBalanceSchema).meta({ id: 'MyLeaveBalanceList' });

export const myLeaveBalancesQuerySchema = z.strictObject({
  periodStart: calendarDateSchema.optional().meta({
    description: 'Any date of the leave year; defaults to the current one.',
  }),
});

export const myLeaveUsageSchema = z
  .object({
    period: leaveYearSchema,
    types: z.array(z.object({ leaveType: leaveTypeRefSchema, days: z.number() })),
  })
  .meta({
    id: 'MyLeaveUsage',
    description: 'Days of approved leave per untracked type in a leave year ("Sakit: 3 hari").',
  });

export const myLeaveUsageQuerySchema = z.strictObject({
  year: z.coerce
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .meta({
      description:
        'The leave year starting in this calendar year (the calendar year, or from the join date ' +
        'anniversary). Defaults to the current leave year.',
    }),
});

export const myLeaveRequestsQuerySchema = z.strictObject({
  status: leaveRequestStatusSchema.optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional().meta({
    description: 'Requests with a date in this calendar year.',
  }),
  leaveTypeId: z.uuid().optional(),
  from: calendarDateSchema.optional().meta({
    description: 'Requests ending on or after this date ("Cuti mendatang": approved, from today).',
  }),
  ...paginationQueryShape,
});

export const myLeaveRequestPageSchema = paginatedSchema(leaveRequestSchema, 'LeaveRequestPage');

export class MyLeaveBalancesDto extends createZodDto(myLeaveBalancesSchema) {}
export class MyLeaveBalancesQueryDto extends createZodDto(myLeaveBalancesQuerySchema) {}
export class MyLeaveUsageDto extends createZodDto(myLeaveUsageSchema) {}
export class MyLeaveUsageQueryDto extends createZodDto(myLeaveUsageQuerySchema) {}
export class MyLeaveRequestsQueryDto extends createZodDto(myLeaveRequestsQuerySchema) {}
export class LeaveRequestPageDto extends createZodDto(myLeaveRequestPageSchema) {}

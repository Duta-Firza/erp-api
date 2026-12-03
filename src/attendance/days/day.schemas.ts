import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { calendarDateSchema } from '../../common/schemas/common.schemas';

/** The longest range one recompute request covers (ATT-07). */
export const MAX_RECOMPUTE_DAYS = 93;

export const recomputeDaysSchema = z
  .strictObject({
    employeeIds: z.array(z.uuid()).min(1).max(200).optional().meta({
      description: 'Employees of the company (EMPLOYEE_NOT_FOUND otherwise). All when absent.',
    }),
    from: calendarDateSchema,
    to: calendarDateSchema.meta({
      description: `At most ${MAX_RECOMPUTE_DAYS} days from \`from\`; days after today are skipped.`,
    }),
  })
  .meta({ id: 'RecomputeAttendanceDaysRequest' });

export const recomputeAcceptedSchema = z
  .object({
    from: calendarDateSchema,
    to: calendarDateSchema,
    employeeCount: z.number().int().meta({ description: 'Employees whose days are recomputed.' }),
  })
  .meta({
    id: 'RecomputeAttendanceDaysAccepted',
    description: 'Queued; computed in the background.',
  });

export class RecomputeDaysDto extends createZodDto(recomputeDaysSchema) {}
export class RecomputeAcceptedDto extends createZodDto(recomputeAcceptedSchema) {}

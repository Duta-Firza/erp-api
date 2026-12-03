import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { attendanceDaySchema } from '../days/day-view.schemas';
import { attendanceEventSchema } from './clock.schemas';

export const hrClockOutRequestSchema = z
  .strictObject({
    time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .meta({
        description:
          'HH:mm, local on the attendance day. A time before the clock-in is read as the next ' +
          'date (a clock-in late in the evening).',
        example: '17:30',
      }),
    reason: z.string().trim().min(10).max(500).meta({
      description: 'Why HR records it, at least 10 characters. Stored as the event note.',
    }),
  })
  .meta({ id: 'HrClockOutRequest' });

export const hrClockOutResultSchema = z
  .object({ event: attendanceEventSchema, day: attendanceDaySchema })
  .meta({ id: 'HrClockOutResult', description: 'The new event and the recomputed day.' });

export class HrClockOutDto extends createZodDto(hrClockOutRequestSchema) {}
export class HrClockOutResultDto extends createZodDto(hrClockOutResultSchema) {}

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  booleanQuerySchema,
  calendarDateSchema,
  instantSchema,
} from '../../common/schemas/common.schemas';
import { SCHEDULE_TYPES } from '../../db/schema';
import { employeeRefSchema } from '../../org/structure/employee-lookup';
import { MAX_REQUIRED_MINUTES, MIN_REQUIRED_MINUTES, WEEKDAY_KEYS } from './schedule-rules';

/** A local time of day, `HH:mm` (00:00 to 23:59). */
export const timeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm')
  .meta({ example: '08:00' });

export const scheduleTypeSchema = z.enum(SCHEDULE_TYPES).meta({
  id: 'ScheduleType',
  description: '`fixed`: start and end times. `flexible`: required minutes per day.',
});

export const scheduleDaySchema = z
  .object({
    working: z.boolean(),
    start: timeOfDaySchema.nullable().meta({ description: 'Fixed working days.' }),
    end: timeOfDaySchema.nullable().meta({ description: 'Fixed working days, after start.' }),
    requiredMinutes: z
      .number()
      .int()
      .nullable()
      .meta({ description: 'Flexible working days, 60 to 960.' }),
    latestStart: timeOfDaySchema.nullable().meta({
      description: 'Flexible working days: lateness counts after it (plus the grace). Optional.',
    }),
  })
  .meta({
    id: 'ScheduleDay',
    description: 'One weekday of a schedule; null where not applicable.',
  });

const scheduleDayInputSchema = z
  .strictObject({
    working: z.boolean(),
    start: timeOfDaySchema.nullable().optional(),
    end: timeOfDaySchema.nullable().optional(),
    requiredMinutes: z
      .number()
      .int()
      .min(MIN_REQUIRED_MINUTES)
      .max(MAX_REQUIRED_MINUTES)
      .nullable()
      .optional(),
    latestStart: timeOfDaySchema.nullable().optional(),
  })
  .meta({
    id: 'ScheduleDayInput',
    description:
      'Fixed working days need start and end (end after start); flexible working days need ' +
      'requiredMinutes. Keys of the other type and of days off are ignored.',
  });

function weekOf<T extends z.ZodType>(day: T) {
  return z.strictObject(
    Object.fromEntries(WEEKDAY_KEYS.map((key) => [key, day])) as Record<
      (typeof WEEKDAY_KEYS)[number],
      T
    >,
  );
}

export const scheduleWeekSchema = weekOf(scheduleDaySchema).meta({
  id: 'ScheduleWeek',
  description: 'Seven days keyed by ISO weekday: 1 = Monday ... 7 = Sunday.',
});

export const scheduleWeekInputSchema = weekOf(scheduleDayInputSchema).meta({
  id: 'ScheduleWeekInput',
  description: 'Seven days keyed by ISO weekday: 1 = Monday ... 7 = Sunday.',
});

const scheduleCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,20}$/, 'Use 1 to 20 letters, digits or dashes')
  .transform((value) => value.toUpperCase())
  .meta({
    description: '1 to 20 letters, digits or dashes, unique in the company. Stored upper case.',
  });
const scheduleNameSchema = z.string().trim().min(2).max(80);
const breakMinutesSchema = z.number().int().min(0).max(240);
const graceMinutesSchema = z.number().int().min(0).max(120);

export const workScheduleSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    type: scheduleTypeSchema,
    days: scheduleWeekSchema,
    breakMinutes: z.number().int(),
    lateGraceMinutes: z.number().int(),
    earlyOutGraceMinutes: z.number().int().meta({ description: 'Fixed schedules only.' }),
    isDefault: z.boolean().meta({ description: 'Applies to employees without an assignment.' }),
    assignedEmployeeCount: z.number().int().meta({
      description: 'Employees with a current or upcoming assignment of this schedule.',
    }),
    archivedAt: instantSchema.nullable(),
    createdAt: instantSchema,
    updatedAt: instantSchema,
  })
  .meta({ id: 'WorkSchedule', description: 'A work schedule of the company (ATT-02).' });

export const workScheduleListSchema = z
  .object({ data: z.array(workScheduleSchema) })
  .meta({ id: 'WorkScheduleList', description: 'The default first, then by name.' });

export const createWorkScheduleSchema = z
  .strictObject({
    code: scheduleCodeSchema,
    name: scheduleNameSchema,
    type: scheduleTypeSchema,
    days: scheduleWeekInputSchema,
    breakMinutes: breakMinutesSchema.default(0).meta({ description: '0 to 240. Default 0.' }),
    lateGraceMinutes: graceMinutesSchema.default(0).meta({ description: '0 to 120. Default 0.' }),
    earlyOutGraceMinutes: graceMinutesSchema
      .default(0)
      .meta({ description: '0 to 120, fixed schedules only. Default 0.' }),
  })
  .meta({ id: 'CreateWorkScheduleRequest' });

export const updateWorkScheduleSchema = z
  .strictObject({
    code: scheduleCodeSchema.optional(),
    name: scheduleNameSchema.optional(),
    type: scheduleTypeSchema.optional().meta({
      description: 'Changing the type revalidates the days (send them for the new type).',
    }),
    days: scheduleWeekInputSchema.optional(),
    breakMinutes: breakMinutesSchema.optional(),
    lateGraceMinutes: graceMinutesSchema.optional(),
    earlyOutGraceMinutes: graceMinutesSchema.optional(),
  })
  .meta({ id: 'UpdateWorkScheduleRequest', description: 'Only the fields to change.' });

export const listWorkSchedulesQuerySchema = z
  .strictObject({
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
  })
  .meta({ id: 'ListWorkSchedulesQuery' });

export const scheduleRefSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    type: scheduleTypeSchema,
    archived: z.boolean(),
  })
  .meta({ id: 'WorkScheduleRef', description: 'A schedule, as shown next to an assignment.' });

export const employeeScheduleSchema = z
  .object({
    id: z.uuid(),
    employee: employeeRefSchema,
    schedule: scheduleRefSchema,
    effectiveFrom: calendarDateSchema,
    effectiveTo: calendarDateSchema.nullable().meta({ description: 'Null: open-ended.' }),
    createdAt: instantSchema,
  })
  .meta({ id: 'EmployeeSchedule', description: 'An assignment of a schedule to an employee.' });

export const employeeScheduleListSchema = paginatedSchema(
  employeeScheduleSchema,
  'EmployeeScheduleList',
);

export const employeeScheduleHistorySchema = z
  .object({ data: z.array(employeeScheduleSchema) })
  .meta({ id: 'EmployeeScheduleHistory', description: 'Newest first.' });

export const ASSIGNMENT_STATUSES = ['current', 'upcoming', 'ended'] as const;

export const listAssignmentsQuerySchema = z
  .strictObject({
    status: z
      .enum(ASSIGNMENT_STATUSES)
      .optional()
      .meta({
        description:
          'current: in force today; upcoming: starts later; ended: ended before today. ' +
          'Default: all. Today is the company date.',
      }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListScheduleAssignmentsQuery' });

export const assignScheduleSchema = z
  .strictObject({
    employeeIds: z.array(z.uuid()).min(1).max(200),
    effectiveFrom: calendarDateSchema.meta({
      description:
        'The new assignment starts that day and is open-ended. The assignment covering it ends ' +
        'the day before; later ones are cancelled. May be in the past.',
    }),
  })
  .meta({ id: 'AssignScheduleRequest' });

export const ASSIGNMENT_FAILURE_CODES = [
  'EMPLOYEE_NOT_FOUND',
  'SCHEDULE_BEFORE_JOIN',
  'EMPLOYMENT_ENDED',
] as const;

export const assignScheduleResultSchema = z
  .object({
    assigned: z.array(z.uuid()).meta({ description: 'Employee IDs that got the assignment.' }),
    failed: z.array(
      z.object({
        employeeId: z.uuid(),
        code: z.enum(ASSIGNMENT_FAILURE_CODES).meta({ id: 'ScheduleAssignmentFailureCode' }),
      }),
    ),
  })
  .meta({ id: 'AssignScheduleResult', description: 'Failed employees are skipped.' });

export const endEmployeeScheduleSchema = z
  .strictObject({
    effectiveTo: calendarDateSchema.meta({
      description: 'The last day, on or after the start (SCHEDULE_END_INVALID).',
    }),
  })
  .meta({ id: 'EndEmployeeScheduleRequest' });

export const scheduleInForceQuerySchema = z
  .strictObject({
    date: calendarDateSchema.optional().meta({
      description: "Default: today in the employee's attendance timezone.",
    }),
  })
  .meta({ id: 'EmployeeScheduleQuery' });

export const scheduleInForceSchema = z
  .object({
    date: calendarDateSchema,
    source: z.enum(['assignment', 'default']).meta({ id: 'ScheduleSource' }),
    schedule: workScheduleSchema.nullable().meta({
      description: 'Null only when the company has no default schedule.',
    }),
    assignment: z
      .object({
        id: z.uuid(),
        effectiveFrom: calendarDateSchema,
        effectiveTo: calendarDateSchema.nullable(),
      })
      .nullable(),
  })
  .meta({ id: 'EmployeeScheduleInForce', description: 'The schedule in force on a date.' });

export const idParamSchema = z.strictObject({ id: z.uuid() });

export class WorkScheduleDto extends createZodDto(workScheduleSchema) {}
export class WorkScheduleListDto extends createZodDto(workScheduleListSchema) {}
export class CreateWorkScheduleDto extends createZodDto(createWorkScheduleSchema) {}
export class UpdateWorkScheduleDto extends createZodDto(updateWorkScheduleSchema) {}
export class ListWorkSchedulesQueryDto extends createZodDto(listWorkSchedulesQuerySchema) {}
export class EmployeeScheduleDto extends createZodDto(employeeScheduleSchema) {}
export class EmployeeScheduleListDto extends createZodDto(employeeScheduleListSchema) {}
export class EmployeeScheduleHistoryDto extends createZodDto(employeeScheduleHistorySchema) {}
export class ListAssignmentsQueryDto extends createZodDto(listAssignmentsQuerySchema) {}
export class AssignScheduleDto extends createZodDto(assignScheduleSchema) {}
export class AssignScheduleResultDto extends createZodDto(assignScheduleResultSchema) {}
export class EndEmployeeScheduleDto extends createZodDto(endEmployeeScheduleSchema) {}
export class ScheduleInForceQueryDto extends createZodDto(scheduleInForceQuerySchema) {}
export class ScheduleInForceDto extends createZodDto(scheduleInForceSchema) {}
export class WorkScheduleIdParamDto extends createZodDto(idParamSchema) {}
export class EmployeeScheduleIdParamDto extends createZodDto(idParamSchema) {}
export class ScheduleEmployeeIdParamDto extends createZodDto(idParamSchema) {}

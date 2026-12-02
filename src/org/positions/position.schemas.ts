import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import {
  booleanQuerySchema,
  instantSchema,
  searchQuerySchema,
} from '../../common/schemas/common.schemas';
import { departmentRefSchema } from '../departments/department.schemas';
import { structureCodeInputSchema, structureNameInputSchema } from '../structure/structure.schemas';

const rankSchema = z
  .number()
  .int()
  .min(1)
  .max(99)
  .meta({ description: '1 to 99, higher meaning more senior.', example: 3 });

const bookkeeping = {
  archivedAt: instantSchema.nullable().meta({ description: 'Set while archived.' }),
  createdAt: instantSchema,
  createdBy: z.uuid().nullable(),
  updatedAt: instantSchema,
  updatedBy: z.uuid().nullable(),
};

export const jobLevelSchema = z
  .object({ id: z.uuid(), name: z.string(), rank: z.number().int(), ...bookkeeping })
  .meta({ id: 'JobLevel', description: 'A seniority level.' });

export const jobLevelListSchema = z
  .object({ data: z.array(jobLevelSchema) })
  .meta({ id: 'JobLevelList', description: 'Every job level of the company, by rank.' });

export const jobLevelRefSchema = z
  .object({ id: z.uuid(), name: z.string(), rank: z.number().int(), archived: z.boolean() })
  .meta({ id: 'JobLevelRef', description: 'A job level, as shown next to a record.' });

export const createJobLevelSchema = z
  .strictObject({
    name: structureNameInputSchema.meta({
      description: 'Unique in the company, any letter case (JOB_LEVEL_NAME_TAKEN).',
    }),
    rank: rankSchema,
  })
  .meta({ id: 'CreateJobLevelRequest' });

export const updateJobLevelSchema = z
  .strictObject({ name: structureNameInputSchema.optional(), rank: rankSchema.optional() })
  .meta({ id: 'UpdateJobLevelRequest', description: 'Only the fields to change.' });

export const listJobLevelsQuerySchema = z
  .strictObject({
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
  })
  .meta({ id: 'ListJobLevelsQuery' });

export const positionSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    code: z.string(),
    departmentId: z.uuid().nullable(),
    department: departmentRefSchema.nullable(),
    jobLevelId: z.uuid().nullable(),
    jobLevel: jobLevelRefSchema.nullable(),
    ...bookkeeping,
  })
  .meta({ id: 'Position', description: 'A job title, optionally in a department and level.' });

export const positionListSchema = paginatedSchema(positionSchema, 'PositionList');

export const positionRefSchema = z
  .object({ id: z.uuid(), code: z.string(), title: z.string(), archived: z.boolean() })
  .meta({ id: 'PositionRef', description: 'A position, as shown next to a record.' });

const departmentIdInput = z.uuid().nullable().optional().meta({
  description: 'An active department of the company (DEPARTMENT_NOT_FOUND, DEPARTMENT_ARCHIVED).',
});
const jobLevelIdInput = z.uuid().nullable().optional().meta({
  description: 'An active job level of the company (JOB_LEVEL_NOT_FOUND, JOB_LEVEL_ARCHIVED).',
});

export const createPositionSchema = z
  .strictObject({
    title: structureNameInputSchema,
    code: structureCodeInputSchema.meta({
      description: 'Unique in the company, archived ones included (POSITION_CODE_TAKEN).',
    }),
    departmentId: departmentIdInput,
    jobLevelId: jobLevelIdInput,
  })
  .meta({ id: 'CreatePositionRequest' });

export const updatePositionSchema = z
  .strictObject({
    title: structureNameInputSchema.optional(),
    code: structureCodeInputSchema.optional(),
    departmentId: departmentIdInput,
    jobLevelId: jobLevelIdInput,
  })
  .meta({ id: 'UpdatePositionRequest', description: 'Only the fields to change.' });

export const listPositionsQuerySchema = z
  .strictObject({
    departmentId: z.uuid().optional(),
    query: searchQuerySchema.optional().meta({ description: 'Matches the title or code.' }),
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListPositionsQuery' });

export const idParamSchema = z.strictObject({ id: z.uuid() });

export class JobLevelDto extends createZodDto(jobLevelSchema) {}
export class JobLevelListDto extends createZodDto(jobLevelListSchema) {}
export class CreateJobLevelDto extends createZodDto(createJobLevelSchema) {}
export class UpdateJobLevelDto extends createZodDto(updateJobLevelSchema) {}
export class ListJobLevelsQueryDto extends createZodDto(listJobLevelsQuerySchema) {}
export class PositionDto extends createZodDto(positionSchema) {}
export class PositionListDto extends createZodDto(positionListSchema) {}
export class CreatePositionDto extends createZodDto(createPositionSchema) {}
export class UpdatePositionDto extends createZodDto(updatePositionSchema) {}
export class ListPositionsQueryDto extends createZodDto(listPositionsQuerySchema) {}
export class StructureIdParamDto extends createZodDto(idParamSchema) {}

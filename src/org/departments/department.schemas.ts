import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { booleanQuerySchema, instantSchema } from '../../common/schemas/common.schemas';
import { employeeRefSchema } from '../structure/employee-lookup';
import { structureCodeInputSchema, structureNameInputSchema } from '../structure/structure.schemas';

export const departmentSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    code: z.string(),
    parentId: z.uuid().nullable().meta({ description: 'Null for a top-level department.' }),
    headEmployeeId: z.uuid().nullable(),
    head: employeeRefSchema.nullable().meta({ description: 'Informational department head.' }),
    archivedAt: instantSchema.nullable().meta({ description: 'Set while archived.' }),
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
    updatedAt: instantSchema,
    updatedBy: z.uuid().nullable(),
  })
  .meta({
    id: 'Department',
    description: 'A department; the client builds the tree from parentId.',
  });

export const departmentListSchema = z
  .object({ data: z.array(departmentSchema) })
  .meta({ id: 'DepartmentList', description: 'Every department of the company, ordered by name.' });

export const departmentRefSchema = z
  .object({ id: z.uuid(), code: z.string(), name: z.string(), archived: z.boolean() })
  .meta({ id: 'DepartmentRef', description: 'A department, as shown next to a record.' });

export const createDepartmentSchema = z
  .strictObject({
    name: structureNameInputSchema,
    code: structureCodeInputSchema.meta({
      description: 'Unique in the company, archived ones included (DEPARTMENT_CODE_TAKEN).',
    }),
    parentId: z
      .uuid()
      .nullable()
      .optional()
      .meta({
        description:
          'An active department of the company. Errors: DEPARTMENT_PARENT_NOT_FOUND, ' +
          'DEPARTMENT_PARENT_ARCHIVED.',
      }),
  })
  .meta({ id: 'CreateDepartmentRequest' });

export const updateDepartmentSchema = z
  .strictObject({
    name: structureNameInputSchema.optional(),
    code: structureCodeInputSchema.optional(),
    parentId: z
      .uuid()
      .nullable()
      .optional()
      .meta({
        description:
          'Moves the department; null makes it top-level. DEPARTMENT_PARENT_CYCLE when ' +
          'the new parent is the department itself or one of its descendants.',
      }),
    headEmployeeId: z.uuid().nullable().optional().meta({
      description: 'An active employee of the company (DEPARTMENT_HEAD_INVALID), or null.',
    }),
  })
  .meta({ id: 'UpdateDepartmentRequest', description: 'Only the fields to change.' });

export const listDepartmentsQuerySchema = z
  .strictObject({
    includeArchived: booleanQuerySchema.optional().meta({ description: 'Default false.' }),
  })
  .meta({ id: 'ListDepartmentsQuery' });

export const departmentIdParamSchema = z.strictObject({ id: z.uuid() });

export class DepartmentDto extends createZodDto(departmentSchema) {}
export class DepartmentListDto extends createZodDto(departmentListSchema) {}
export class CreateDepartmentDto extends createZodDto(createDepartmentSchema) {}
export class UpdateDepartmentDto extends createZodDto(updateDepartmentSchema) {}
export class ListDepartmentsQueryDto extends createZodDto(listDepartmentsQuerySchema) {}
export class DepartmentIdParamDto extends createZodDto(departmentIdParamSchema) {}

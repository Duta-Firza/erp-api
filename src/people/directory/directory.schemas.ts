import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { searchQuerySchema } from '../../common/schemas/common.schemas';
import { departmentRefSchema } from '../../org/departments/department.schemas';
import { positionRefSchema } from '../../org/positions/position.schemas';
import { workLocationRefSchema } from '../../org/work-locations/work-location.schemas';
import {
  avatarUrlSchema,
  employmentStatusSchema,
  employmentTypeSchema,
  localDateSchema,
  workArrangementSchema,
} from '../employees/employee.schemas';

const cardFields = {
  employeeId: z.uuid(),
  fullName: z.string(),
  avatarUrl: avatarUrlSchema,
  primaryPosition: positionRefSchema.nullable(),
  department: departmentRefSchema.nullable(),
};

export const directoryCardSchema = z
  .object(cardFields)
  .meta({ id: 'DirectoryCard', description: 'A colleague in the directory: public fields only.' });

export const directoryListSchema = paginatedSchema(directoryCardSchema, 'DirectoryList');

export const listDirectoryQuerySchema = z
  .strictObject({
    query: searchQuerySchema.optional().meta({
      description: 'Matches the name, the primary position title or the department name.',
    }),
    departmentId: z.uuid().optional(),
    workLocationId: z.uuid().optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListDirectoryQuery' });

export const directoryEmploymentSchema = z
  .object({
    employeeNo: z.string(),
    employmentType: employmentTypeSchema,
    workArrangement: workArrangementSchema,
    joinDate: localDateSchema,
    contractEndDate: localDateSchema.nullable(),
  })
  .meta({
    id: 'DirectoryEmployment',
    description:
      'Employment fields: only for the person, a manager above them (up to 10 levels) or a ' +
      'holder of people.employee.read.',
  });

export const directoryProfileSchema = z
  .object({
    ...cardFields,
    status: employmentStatusSchema.meta({
      description: 'ended only for holders of people.employee.read (others get 404).',
    }),
    email: z.string().meta({ description: 'The work email (the login email).' }),
    phone: z.string().optional().meta({
      description: 'E.164. Present only when the person shows it in the directory.',
    }),
    positions: z
      .array(
        z
          .object({ position: positionRefSchema, isPrimary: z.boolean() })
          .meta({ id: 'DirectoryPosition' }),
      )
      .meta({ description: 'Active positions: the primary first, then concurrent ones.' }),
    departmentPath: z
      .array(z.object({ id: z.uuid(), name: z.string() }).meta({ id: 'DepartmentPathItem' }))
      .meta({ description: 'Root first, ending with the department. Empty without one.' }),
    workLocation: workLocationRefSchema.nullable(),
    manager: directoryCardSchema.nullable(),
    directReports: z.array(directoryCardSchema).meta({ description: 'Active, by name.' }),
    employment: directoryEmploymentSchema.nullable().meta({
      description: 'Null when the viewer may not see the employment fields.',
    }),
  })
  .meta({ id: 'DirectoryProfile', description: 'A colleague’s profile (PPL-03).' });

export const teamMemberSchema = z
  .object({
    ...cardFields,
    isDirect: z.boolean().meta({ description: 'A direct report (false: an indirect one).' }),
    employmentType: employmentTypeSchema,
    contractEndDate: localDateSchema.nullable(),
  })
  .meta({ id: 'TeamMember', description: 'One of the caller’s reports.' });

export const teamListSchema = z
  .object({ data: z.array(teamMemberSchema).meta({ description: 'Active reports, by name.' }) })
  .meta({ id: 'TeamList' });

export const myTeamQuerySchema = z
  .strictObject({
    include: z.enum(['direct', 'all']).default('direct').meta({
      description: 'direct: direct reports only; all: also indirect ones (up to 10 levels).',
    }),
  })
  .meta({ id: 'MyTeamQuery' });

export const directoryEmployeeParamSchema = z.strictObject({ employeeId: z.uuid() });

export class DirectoryListDto extends createZodDto(directoryListSchema) {}
export class ListDirectoryQueryDto extends createZodDto(listDirectoryQuerySchema) {}
export class DirectoryProfileDto extends createZodDto(directoryProfileSchema) {}
export class TeamListDto extends createZodDto(teamListSchema) {}
export class MyTeamQueryDto extends createZodDto(myTeamQuerySchema) {}
export class DirectoryEmployeeParamDto extends createZodDto(directoryEmployeeParamSchema) {}

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { roleCodeSchema } from '../../iam/access/access.schemas';
import { departmentRefSchema } from '../../org/departments/department.schemas';
import { positionRefSchema } from '../../org/positions/position.schemas';
import {
  employmentEndReasonSchema,
  employmentStatusSchema,
  employmentTypeSchema,
  localDateSchema,
} from '../employees/employee.schemas';

export const myEmploymentSummarySchema = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    status: employmentStatusSchema,
    employmentType: employmentTypeSchema,
    department: departmentRefSchema.nullable(),
    primaryPosition: positionRefSchema.nullable().meta({
      description: 'The active primary position, else the latest one.',
    }),
    joinDate: localDateSchema,
    endDate: localDateSchema.nullable().meta({
      description: 'The last working day: set when ended, or pending on an active employment.',
    }),
    endReason: employmentEndReasonSchema.nullable(),
  })
  .meta({ id: 'MyEmploymentSummary', description: 'One employment of the signed-in user.' });

export const myCompanySchema = z
  .object({
    company: z
      .object({
        id: z.uuid(),
        code: z.string().meta({ description: 'Upper case. Use it lower case in URLs.' }),
        displayName: z.string(),
        brandColor: z.string().nullable(),
        logoUrl: z.string().nullable().meta({
          description: 'Presigned logo URL, valid for 5 minutes. Null without one: show initials.',
        }),
      })
      .meta({ id: 'MyCompanyRef' }),
    roles: z.array(roleCodeSchema).meta({
      description: 'The role codes held there, as on `/me` (employee for an active employment).',
    }),
    isDefault: z.boolean().meta({ description: 'The default company ("Utama").' }),
    employment: myEmploymentSummarySchema.nullable().meta({
      description: 'The active employment there; null for role-only members.',
    }),
    endedEmployments: z.array(myEmploymentSummarySchema).meta({
      description: 'Ended employments there ("Riwayat"), newest first.',
    }),
  })
  .meta({ id: 'MyCompany', description: 'A company the user can open, with their place in it.' });

export const myCompanyListSchema = z
  .object({ data: z.array(myCompanySchema) })
  .meta({ id: 'MyCompanyList' });

export class MyCompanyListDto extends createZodDto(myCompanyListSchema) {}

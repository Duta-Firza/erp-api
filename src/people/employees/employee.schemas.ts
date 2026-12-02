import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema, searchQuerySchema } from '../../common/schemas/common.schemas';
import {
  EMPLOYMENT_END_REASONS,
  EMPLOYMENT_STATUSES,
  EMPLOYMENT_TYPES,
  USER_STATUSES,
  WORK_ARRANGEMENTS,
} from '../../db/schema';
import { invitationStatusSchema } from '../../iam/invitations/invitation.schemas';
import { ACCOUNT_STATUSES } from '../../iam/invitations/invitation-rules';
import { departmentRefSchema } from '../../org/departments/department.schemas';
import { positionRefSchema } from '../../org/positions/position.schemas';
import { employeeRefSchema } from '../../org/structure/employee-lookup';
import { workLocationRefSchema } from '../../org/work-locations/work-location.schemas';
import { normalizePhone } from '../employment-rules';

export const employmentTypeSchema = z.enum(EMPLOYMENT_TYPES).meta({
  id: 'EmploymentType',
  description: 'permanent (PKWTT), contract (PKWT), probation, intern or freelance.',
});
export const workArrangementSchema = z.enum(WORK_ARRANGEMENTS).meta({ id: 'WorkArrangement' });
export const employmentEndReasonSchema = z
  .enum(EMPLOYMENT_END_REASONS)
  .meta({ id: 'EmploymentEndReason' });
export const employmentStatusSchema = z.enum(EMPLOYMENT_STATUSES).meta({ id: 'EmploymentStatus' });

/** A calendar date, `YYYY-MM-DD`. */
export const localDateSchema = z.iso.date().meta({ example: '2026-12-01' });

const phoneInput = z
  .string()
  .max(32)
  .transform((value, context) => {
    if (value.trim() === '') {
      return null;
    }
    const phone = normalizePhone(value);
    if (phone === null) {
      context.addIssue({
        code: 'custom',
        message: 'Use an international (+62...) or 08... number',
      });
      return z.NEVER;
    }
    return phone;
  })
  .meta({ description: 'Stored as E.164; 08... becomes +628...', example: '+6281234567890' });

const fullNameInput = z.string().trim().min(2).max(120);
const employeeNoInput = z.string().trim().min(1).max(30).meta({
  description: 'Entered by HR. Unique among active employees of the company (EMPLOYEE_NO_TAKEN).',
});

export const employeePersonSchema = z
  .object({
    id: z.uuid().meta({ description: 'The user ID.' }),
    email: z.string(),
    fullName: z.string(),
    phone: z.string().nullable(),
    accountStatus: z.enum(USER_STATUSES),
  })
  .meta({ id: 'EmployeePerson', description: 'Person data, shared by every company.' });

export const accountStatusSchema = z.enum(ACCOUNT_STATUSES).meta({
  id: 'AccountStatus',
  description:
    'IAM-03, in this order: active (the person has a password), invited (the latest invitation ' +
    'here is pending), expired (it expired), not_invited (anything else, also after a revoke).',
});

export const employeeInvitationSchema = z
  .object({
    id: z.uuid(),
    status: invitationStatusSchema,
    sentAt: instantSchema,
    expiresAt: instantSchema.nullable(),
  })
  .meta({
    id: 'EmployeeInvitation',
    description: 'The latest invitation of the person in this company (resend or revoke it by ID).',
  });

export const employeePositionSchema = z
  .object({
    id: z.uuid(),
    positionId: z.uuid(),
    position: positionRefSchema,
    isPrimary: z.boolean(),
    startDate: localDateSchema,
    endDate: localDateSchema.nullable(),
    active: z.boolean().meta({ description: 'End date null or in the future.' }),
  })
  .meta({ id: 'EmployeePosition', description: 'A position the employee holds or held.' });

export const employeeSummarySchema = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    status: employmentStatusSchema,
    employmentType: employmentTypeSchema,
    workArrangement: workArrangementSchema,
    person: z
      .object({ id: z.uuid(), email: z.string(), fullName: z.string() })
      .meta({ id: 'EmployeePersonSummary' }),
    department: departmentRefSchema.nullable(),
    primaryPosition: positionRefSchema.nullable(),
    joinDate: localDateSchema,
    endDate: localDateSchema.nullable(),
    accountStatus: accountStatusSchema,
    invitation: employeeInvitationSchema.nullable(),
  })
  .meta({ id: 'EmployeeSummary', description: 'An employee in a list.' });

export const employeeListSchema = paginatedSchema(employeeSummarySchema, 'EmployeeList');

const employeeFields = {
  id: z.uuid(),
  employeeNo: z.string(),
  status: employmentStatusSchema,
  employmentType: employmentTypeSchema,
  workArrangement: workArrangementSchema,
  person: employeePersonSchema,
  personDataEditable: z.boolean().meta({
    description:
      'Whether the caller may change fullName and phone here: only while the account never ' +
      'signed in and has no other active employment, or for a Group Super Admin.',
  }),
  departmentId: z.uuid().nullable(),
  department: departmentRefSchema.nullable(),
  managerEmployeeId: z.uuid().nullable(),
  manager: employeeRefSchema.nullable(),
  workLocationId: z.uuid().nullable(),
  workLocation: workLocationRefSchema.nullable(),
  joinDate: localDateSchema,
  contractEndDate: localDateSchema.nullable(),
  endDate: localDateSchema.nullable().meta({
    description: 'The last working day. Set with status active while the end is pending.',
  }),
  endReason: employmentEndReasonSchema.nullable(),
  positions: z.array(employeePositionSchema).meta({
    description: 'Active positions first (primary first), then ended ones, newest first.',
  }),
  accountStatus: accountStatusSchema,
  invitation: employeeInvitationSchema.nullable(),
  createdAt: instantSchema,
  createdBy: z.uuid().nullable(),
  updatedAt: instantSchema,
  updatedBy: z.uuid().nullable(),
};

export const employeeSchema = z
  .object(employeeFields)
  .meta({ id: 'Employee', description: 'An employment record with its positions.' });

export const createdEmployeeSchema = z
  .object({
    ...employeeFields,
    linkedExistingAccount: z.boolean().meta({
      description: 'True when the email already had an account, which was linked (no new account).',
    }),
  })
  .meta({ id: 'CreatedEmployee' });

const newPositionSchema = z
  .strictObject({
    positionId: z.uuid().meta({ description: 'An active position (POSITION_NOT_FOUND, ...).' }),
    isPrimary: z.boolean().default(false),
    startDate: localDateSchema.optional().meta({ description: 'Defaults to the join date.' }),
  })
  .meta({ id: 'NewEmployeePosition' });

const departmentIdInput = z.uuid().nullable().optional().meta({
  description: 'An active department (DEPARTMENT_NOT_FOUND, DEPARTMENT_ARCHIVED).',
});
const managerInput = z.uuid().nullable().optional().meta({
  description: 'An active employee of the company (MANAGER_INVALID, MANAGER_CYCLE).',
});
const workLocationIdInput = z.uuid().nullable().optional().meta({
  description: 'An active work location (WORK_LOCATION_NOT_FOUND, WORK_LOCATION_ARCHIVED).',
});
const contractEndDateInput = localDateSchema.nullable().optional().meta({
  description:
    'Contract, probation and intern only, on or after the join date (CONTRACT_END_DATE_INVALID).',
});

export const createEmployeeSchema = z
  .strictObject({
    email: z.email().max(320).meta({
      description: 'The identity key. An existing account is linked, never duplicated.',
    }),
    fullName: fullNameInput.meta({ description: 'Ignored when an existing account is linked.' }),
    phone: phoneInput.nullable().optional().meta({
      description: 'Ignored when an existing account is linked.',
    }),
    employeeNo: employeeNoInput,
    employmentType: employmentTypeSchema,
    workArrangement: workArrangementSchema,
    departmentId: departmentIdInput,
    managerEmployeeId: managerInput,
    workLocationId: workLocationIdInput,
    joinDate: localDateSchema,
    contractEndDate: contractEndDateInput,
    positions: z
      .array(newPositionSchema)
      .max(20)
      .optional()
      .refine((items) => (items ?? []).filter((item) => item.isPrimary).length <= 1, {
        message: 'At most one primary position',
      })
      .refine(
        (items) =>
          new Set((items ?? []).map((item) => item.positionId)).size === (items ?? []).length,
        { message: 'Each position once' },
      ),
  })
  .meta({ id: 'CreateEmployeeRequest' });

export const updateEmployeeSchema = z
  .strictObject({
    fullName: fullNameInput.optional().meta({
      description: 'Person data: only when personDataEditable (PERSON_DATA_LOCKED).',
    }),
    phone: phoneInput.nullable().optional().meta({
      description: 'Person data: only when personDataEditable (PERSON_DATA_LOCKED).',
    }),
    employeeNo: employeeNoInput.optional(),
    employmentType: employmentTypeSchema.optional(),
    workArrangement: workArrangementSchema.optional(),
    departmentId: departmentIdInput,
    managerEmployeeId: managerInput,
    workLocationId: workLocationIdInput,
    joinDate: localDateSchema.optional(),
    contractEndDate: contractEndDateInput,
  })
  .meta({ id: 'UpdateEmployeeRequest', description: 'Only the fields to change.' });

export const addEmployeePositionSchema = z
  .strictObject({
    positionId: z.uuid(),
    isPrimary: z.boolean().default(false).meta({
      description: 'At most one active primary position (PRIMARY_POSITION_EXISTS).',
    }),
    startDate: localDateSchema,
  })
  .meta({ id: 'AddEmployeePositionRequest' });

export const endEmployeePositionSchema = z
  .strictObject({
    endDate: localDateSchema.meta({ description: 'On or after the start date.' }),
  })
  .meta({ id: 'EndEmployeePositionRequest' });

export const endEmploymentSchema = z
  .strictObject({
    endDate: localDateSchema.meta({
      description:
        'The last working day, on or after the join date. Today or earlier ends the ' +
        'employment at once; a later date is closed by the daily job the day after.',
    }),
    endReason: employmentEndReasonSchema,
    reassignReportsTo: z
      .uuid()
      .optional()
      .meta({
        description:
          'A new manager for the active direct reports. Without it, EMPLOYEE_HAS_REPORTS while ' +
          'there are any.',
      }),
  })
  .meta({ id: 'EndEmploymentRequest' });

export const listEmployeesQuerySchema = z
  .strictObject({
    query: searchQuerySchema.optional().meta({
      description: 'Matches the name, email or employee number.',
    }),
    status: employmentStatusSchema.optional(),
    departmentId: z.uuid().optional(),
    employmentType: employmentTypeSchema.optional(),
    managerEmployeeId: z.uuid().optional().meta({
      description: 'Only the direct reports of this employee.',
    }),
    accountStatus: accountStatusSchema.optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListEmployeesQuery' });

export const employeeEmailLookupRequestSchema = z
  .strictObject({
    email: z.email().max(320).meta({ example: 'andi.pratama@example.test' }),
  })
  .meta({ id: 'EmployeeEmailLookupRequest' });

export const employeeEmailLookupSchema = z
  .object({
    status: z.enum(['new', 'existing_account', 'already_active']).meta({
      id: 'EmployeeEmailStatus',
      description:
        'new: no account (one is created on save). existing_account: an account will be linked ' +
        '("Akun sudah ada"). already_active: an active employment exists in this company ' +
        '(saving answers EMPLOYEE_ALREADY_ACTIVE).',
    }),
    fullName: z.string().optional().meta({
      description: 'The account name, for existing_account and already_active only.',
    }),
  })
  .meta({ id: 'EmployeeEmailLookup', description: 'Nothing else about the person is returned.' });

export const employeeIdParamSchema = z.strictObject({ id: z.uuid() });
export const employeePositionParamSchema = z.strictObject({
  id: z.uuid(),
  employeePositionId: z.uuid(),
});

export class EmployeeDto extends createZodDto(employeeSchema) {}
export class CreatedEmployeeDto extends createZodDto(createdEmployeeSchema) {}
export class EmployeeListDto extends createZodDto(employeeListSchema) {}
export class CreateEmployeeDto extends createZodDto(createEmployeeSchema) {}
export class UpdateEmployeeDto extends createZodDto(updateEmployeeSchema) {}
export class AddEmployeePositionDto extends createZodDto(addEmployeePositionSchema) {}
export class EndEmployeePositionDto extends createZodDto(endEmployeePositionSchema) {}
export class EndEmploymentDto extends createZodDto(endEmploymentSchema) {}
export class ListEmployeesQueryDto extends createZodDto(listEmployeesQuerySchema) {}
export class EmployeeEmailLookupRequestDto extends createZodDto(employeeEmailLookupRequestSchema) {}
export class EmployeeEmailLookupDto extends createZodDto(employeeEmailLookupSchema) {}
export class EmployeeIdParamDto extends createZodDto(employeeIdParamSchema) {}
export class EmployeePositionParamDto extends createZodDto(employeePositionParamSchema) {}

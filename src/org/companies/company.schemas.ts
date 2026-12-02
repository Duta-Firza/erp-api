import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema, timezoneSchema } from '../../common/schemas/common.schemas';
import { COMPANY_STATUSES } from '../../db/schema';
import { userRefSchema } from '../../iam/roles/role.schemas';
import { isValidTaxId, normalizeTaxId } from './company-rules';

export const companyStatusSchema = z.enum(COMPANY_STATUSES).meta({ id: 'CompanyStatus' });

export const companyRefSchema = z
  .object({ id: z.uuid(), code: z.string(), displayName: z.string(), status: companyStatusSchema })
  .meta({ id: 'CompanyRef', description: 'A company, as shown next to another one.' });

const companyFields = {
  id: z.uuid(),
  code: z.string().meta({ description: 'Upper case and immutable. Lower case in URLs.' }),
  legalName: z.string(),
  displayName: z.string(),
  parentCompanyId: z.uuid().nullable(),
  parent: companyRefSchema.nullable(),
  brandColor: z.string().nullable().meta({ description: '#RRGGBB' }),
  defaultTimezone: timezoneSchema,
  status: companyStatusSchema,
  logoFileId: z.uuid().nullable(),
  logoUrl: z.string().nullable().meta({
    description: 'Presigned image URL, valid for 5 minutes. Null without a logo.',
  }),
};

export const companySummarySchema = z
  .object(companyFields)
  .meta({ id: 'CompanySummary', description: 'A company in a list.' });

export const companySchema = z
  .object({
    ...companyFields,
    address: z.string().nullable(),
    taxId: z.string().nullable().meta({ description: 'NPWP: 15 or 16 digits, unformatted.' }),
    archivedAt: instantSchema.nullable(),
    archivedBy: z.uuid().nullable(),
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
    updatedAt: instantSchema,
    updatedBy: z.uuid().nullable(),
    children: z.array(companyRefSchema),
  })
  .meta({ id: 'Company', description: 'A company with its parent and child summaries.' });

export const companyListSchema = paginatedSchema(companySummarySchema, 'CompanyList');

const brandColorInput = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Use #RRGGBB')
  .transform((value) => value.toUpperCase());

const taxIdInput = z
  .string()
  .max(32)
  .transform(normalizeTaxId)
  .refine(isValidTaxId, 'An NPWP has 15 or 16 digits (dots and dashes are ignored)')
  .meta({ description: 'NPWP. Dots and dashes are stripped.', example: '01.234.567.8-901.000' });

const addressInput = z
  .string()
  .trim()
  .max(500)
  .transform((value) => (value === '' ? null : value));

export const createCompanySchema = z
  .strictObject({
    code: z
      .string()
      .max(32)
      .meta({
        description:
          '2 to 10 characters: an upper-case letter, then upper-case letters or digits. Errors: ' +
          'COMPANY_CODE_INVALID, COMPANY_CODE_RESERVED, COMPANY_CODE_TAKEN.',
        example: 'DF18',
      }),
    legalName: z.string().trim().min(2).max(200),
    displayName: z.string().trim().min(2).max(60),
    parentCompanyId: z.uuid().nullable().optional(),
    brandColor: brandColorInput.nullable().optional(),
    defaultTimezone: timezoneSchema
      .optional()
      .meta({ description: 'Defaults to the group default.' }),
    address: addressInput.nullable().optional(),
    taxId: taxIdInput.nullable().optional(),
  })
  .meta({ id: 'CreateCompanyRequest' });

export const updateCompanySchema = z
  .strictObject({
    code: z.unknown().optional().meta({
      description: 'Immutable: sending it in any form returns 422 COMPANY_CODE_IMMUTABLE.',
    }),
    legalName: z.string().trim().min(2).max(200).optional(),
    displayName: z.string().trim().min(2).max(60).optional(),
    parentCompanyId: z.uuid().nullable().optional(),
    brandColor: brandColorInput.nullable().optional(),
    defaultTimezone: timezoneSchema.optional(),
    address: addressInput.nullable().optional(),
    taxId: taxIdInput.nullable().optional(),
    logoFileId: z
      .uuid()
      .nullable()
      .optional()
      .meta({
        description:
          'A completed company_logo upload of this company (FILE_NOT_FOUND), or null to remove the ' +
          'logo. The previous logo is deleted.',
      }),
  })
  .meta({ id: 'UpdateCompanyRequest', description: 'Only the fields to change.' });

export const archiveCompanySchema = z
  .strictObject({
    confirmCode: z.string().min(1).max(32).meta({ description: 'The company code, typed again.' }),
  })
  .meta({ id: 'ArchiveCompanyRequest' });

export const listCompaniesQuerySchema = z
  .strictObject({
    query: z.string().trim().max(100).optional().meta({
      description: 'Matches the code, legal name or display name.',
    }),
    status: companyStatusSchema.optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListCompaniesQuery' });

export const companyAdminSchema = z
  .object({
    assignmentId: z.uuid(),
    user: userRefSchema,
    createdAt: instantSchema,
    createdBy: z.uuid().nullable(),
  })
  .meta({ id: 'CompanyAdmin' });

export const companyAdminListSchema = paginatedSchema(companyAdminSchema, 'CompanyAdminList');

export const assignCompanyAdminSchema = z
  .strictObject({ userId: z.uuid() })
  .meta({ id: 'AssignCompanyAdminRequest' });

export const pageQuerySchema = z
  .strictObject({ ...paginationQueryShape })
  .meta({ id: 'PageQuery' });

export const companyIdParamSchema = z.strictObject({ id: z.uuid() });
export const companyAdminParamSchema = z.strictObject({ id: z.uuid(), userId: z.uuid() });

export class CompanyDto extends createZodDto(companySchema) {}
export class CompanyListDto extends createZodDto(companyListSchema) {}
export class CreateCompanyDto extends createZodDto(createCompanySchema) {}
export class UpdateCompanyDto extends createZodDto(updateCompanySchema) {}
export class ArchiveCompanyDto extends createZodDto(archiveCompanySchema) {}
export class ListCompaniesQueryDto extends createZodDto(listCompaniesQuerySchema) {}
export class CompanyAdminDto extends createZodDto(companyAdminSchema) {}
export class CompanyAdminListDto extends createZodDto(companyAdminListSchema) {}
export class AssignCompanyAdminDto extends createZodDto(assignCompanyAdminSchema) {}
export class PageQueryDto extends createZodDto(pageQuerySchema) {}
export class CompanyIdParamDto extends createZodDto(companyIdParamSchema) {}
export class CompanyAdminParamDto extends createZodDto(companyAdminParamSchema) {}

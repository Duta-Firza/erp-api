import type { CompanyRow } from '../../db/schema';
import type { CompanyRoleAssignmentView } from '../../iam/roles/company-role-assignments.service';
import type { FilesService } from '../../platform/storage/files.service';
import type { CompanyRef, CompanyWithRelations } from './companies.service';

/** `logoUrl`: the presigned logo URL (PLT-02), from `FilesService.imageUrl()`. */
export function toCompanySummary(
  company: CompanyRow,
  parent: CompanyRef | null,
  logoUrl: string | null,
) {
  return {
    id: company.id,
    code: company.code,
    legalName: company.legalName,
    displayName: company.displayName,
    parentCompanyId: company.parentCompanyId,
    parent,
    brandColor: company.brandColor,
    defaultTimezone: company.defaultTimezone,
    status: company.status,
    logoFileId: company.logoFileId,
    logoUrl,
  };
}

export function toCompany(
  { company, parent, children }: CompanyWithRelations,
  logoUrl: string | null,
) {
  return {
    ...toCompanySummary(company, parent, logoUrl),
    address: company.address,
    taxId: company.taxId,
    archivedAt: company.archivedAt?.toISOString() ?? null,
    archivedBy: company.archivedBy,
    createdAt: company.createdAt.toISOString(),
    createdBy: company.createdBy,
    updatedAt: company.updatedAt.toISOString(),
    updatedBy: company.updatedBy,
    children,
  };
}

export function toCompanyAdmin(assignment: CompanyRoleAssignmentView) {
  return {
    assignmentId: assignment.id,
    user: assignment.user,
    createdAt: assignment.createdAt,
    createdBy: assignment.createdBy,
  };
}

/** The presigned URL of a company's logo, or `null`. */
export function companyLogoUrl(files: FilesService, company: CompanyRow): Promise<string | null> {
  return files.imageUrl(company.logoFileId, 'company_logo', company.id);
}

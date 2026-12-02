import type { CompanyRow } from '../../db/schema';
import type { CompanyRoleAssignmentView } from '../../iam/roles/company-role-assignments.service';
import type { CompanyRef, CompanyWithRelations } from './companies.service';

export function toCompanySummary(company: CompanyRow, parent: CompanyRef | null) {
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
    logoUrl: null,
  };
}

export function toCompany({ company, parent, children }: CompanyWithRelations) {
  return {
    ...toCompanySummary(company, parent),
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

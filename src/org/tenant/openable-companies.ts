import { Injectable } from '@nestjs/common';
import type { CompanyRow } from '../../db/schema';
import { AccessService } from '../../iam/access/access.service';
import { EmploymentDirectory } from '../../iam/access/employment-directory';
import type { PermissionCode, RoleCode } from '../../iam/access/permission-catalog';
import {
  type EffectivePermissions,
  type HeldRole,
  resolvePermissions,
} from '../../iam/access/permission-resolution';
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { RolesService } from '../../iam/roles/roles.service';
import { CompaniesService } from '../companies/companies.service';

/** A company the signed-in user can open, with their roles and effective permissions there. */
export interface OpenableCompany {
  readonly company: CompanyRow;
  /** Company role codes, including the implicit `employee` role of an active employment. */
  readonly roles: RoleCode[];
  readonly permissions: PermissionCode[];
}

export interface OwnCompanies {
  readonly groupRoles: HeldRole[];
  readonly groupPermissions: EffectivePermissions['group'];
  /** Ordered by company code. */
  readonly companies: OpenableCompany[];
}

/**
 * The companies the signed-in user can open (ORG-03, IAM-05, PPL-01, PPL-02): where they hold a
 * company role or an active employment (read across companies in the self context, ADR 0009), or
 * every company for a group role with `org.company.access_any` (archived ones included). Archived
 * companies are left out for everybody else, as the tenant guard refuses them. `/me`, "My
 * companies" and the default company all use this one list.
 */
@Injectable()
export class OpenableCompanies {
  constructor(
    private readonly access: AccessService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly employments: EmploymentDirectory,
    private readonly roles: RolesService,
    private readonly companies: CompaniesService,
  ) {}

  async ofUser(userId: string): Promise<OwnCompanies> {
    const groupRoles = await this.access.groupRoles(userId);
    const { group } = resolvePermissions(groupRoles);
    const own = await this.companyRoles.ownAssignments();
    const employedIn = new Set(await this.employments.ownActiveEmploymentCompanyIds());
    const employeeRoleId = employedIn.size > 0 ? await this.roles.idOf('employee') : null;
    const permissionsByRole = await this.access.permissionsByRole([
      ...own.map((row) => row.roleId),
      ...(employeeRoleId === null ? [] : [employeeRoleId]),
    ]);
    const memberOf = [...new Set([...own.map((row) => row.companyId), ...employedIn])];
    const rows = group.has('org.company.access_any')
      ? await this.companies.all({ activeOnly: false })
      : (await this.companies.findMany(memberOf)).filter((company) => company.status === 'active');

    return {
      groupRoles,
      groupPermissions: group,
      companies: rows.map((company) => {
        const companyRoles: HeldRole[] = own
          .filter((row) => row.companyId === company.id)
          .map((row) => ({ code: row.code, permissions: permissionsByRole.get(row.roleId) ?? [] }));
        if (employeeRoleId !== null && employedIn.has(company.id)) {
          companyRoles.push({
            code: 'employee',
            permissions: permissionsByRole.get(employeeRoleId) ?? [],
          });
        }
        return {
          company,
          roles: [...new Set(companyRoles.map((role) => role.code))].sort(),
          permissions: [...resolvePermissions(groupRoles, companyRoles).company].sort(),
        };
      }),
    };
  }
}

/**
 * The default company to report on `/me` (PPL-02): the stored one while the user can still open
 * it. `clear` tells the caller to remove a stored default that is no longer usable.
 */
export function usableDefaultCompany(
  storedId: string | null,
  openableIds: readonly string[],
): { defaultCompanyId: string | null; clear: boolean } {
  if (storedId === null) {
    return { defaultCompanyId: null, clear: false };
  }
  return openableIds.includes(storedId)
    ? { defaultCompanyId: storedId, clear: false }
    : { defaultCompanyId: null, clear: true };
}

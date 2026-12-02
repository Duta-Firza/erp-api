import { Injectable } from '@nestjs/common';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { RolesService } from '../roles/roles.service';
import { AccessService } from './access.service';
import { EmploymentDirectory } from './employment-directory';
import { type Membership, resolveMembership } from './membership';
import type { HeldRole } from './permission-resolution';
import { type EffectivePermissions, resolvePermissions } from './permission-resolution';

export interface CompanyAccess extends Membership {
  /** Effective permissions in the company (group roles plus the company's roles). */
  readonly permissions: EffectivePermissions;
  /** Company roles, including the implicit `employee` role of an active employment. */
  readonly companyRoles: HeldRole[];
}

/**
 * Who may open a company and with which permissions (ORG-03, IAM-05, PPL-01): a company role, an
 * active employment (with the implicit `employee` role), or a group role granting
 * `org.company.access_any`.
 */
@Injectable()
export class MembershipService {
  constructor(
    private readonly access: AccessService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly roles: RolesService,
    private readonly employments: EmploymentDirectory,
  ) {}

  async resolve(userId: string, companyId: string): Promise<CompanyAccess> {
    const [groupRoles, companyRoleRows, activeEmploymentCount] = await Promise.all([
      this.access.groupRoles(userId),
      this.companyRoles.rolesOf(userId, companyId),
      this.employments.activeEmploymentCount(userId, companyId),
    ]);
    const held =
      activeEmploymentCount > 0
        ? [...companyRoleRows, { roleId: await this.roles.idOf('employee'), code: 'employee' }]
        : companyRoleRows;
    const companyRoles = await this.access.withPermissions(held);
    const permissions = resolvePermissions(groupRoles, companyRoles);
    const membership = resolveMembership({
      companyRoleCount: companyRoleRows.length,
      activeEmploymentCount,
      groupPermissions: permissions.group,
    });
    return { ...membership, permissions, companyRoles };
  }

  /** Whether the user is a member of the company in the sense of ORG-03 (IAM-05 `USER_NOT_MEMBER`). */
  async canOpen(userId: string, companyId: string): Promise<boolean> {
    return (await this.resolve(userId, companyId)).canOpen;
  }
}

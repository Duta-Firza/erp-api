import { Injectable } from '@nestjs/common';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { AccessService } from './access.service';
import { type Membership, resolveMembership } from './membership';
import type { HeldRole } from './permission-resolution';
import { type EffectivePermissions, resolvePermissions } from './permission-resolution';

export interface CompanyAccess extends Membership {
  /** Effective permissions in the company (group roles plus the company's roles). */
  readonly permissions: EffectivePermissions;
  readonly companyRoles: HeldRole[];
}

/**
 * Who may open a company and with which permissions (ORG-03, IAM-05). Employments join the rule in
 * PPL-01: `activeEmploymentCount` is the seam.
 */
@Injectable()
export class MembershipService {
  constructor(
    private readonly access: AccessService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
  ) {}

  async resolve(userId: string, companyId: string): Promise<CompanyAccess> {
    const [groupRoles, companyRoleRows] = await Promise.all([
      this.access.groupRoles(userId),
      this.companyRoles.rolesOf(userId, companyId),
    ]);
    const companyRoles = await this.access.withPermissions(companyRoleRows);
    const permissions = resolvePermissions(groupRoles, companyRoles);
    const membership = resolveMembership({
      companyRoleCount: companyRoles.length,
      // PPL-01: count the user's active employments in the company here.
      activeEmploymentCount: 0,
      groupPermissions: permissions.group,
    });
    return { ...membership, permissions, companyRoles };
  }

  /** Whether the user is a member of the company in the sense of ORG-03 (IAM-05 `USER_NOT_MEMBER`). */
  async canOpen(userId: string, companyId: string): Promise<boolean> {
    return (await this.resolve(userId, companyId)).canOpen;
  }
}

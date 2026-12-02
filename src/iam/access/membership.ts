import type { PermissionCode } from './permission-catalog';

export interface MembershipInput {
  /** Company roles the user holds in the company (IAM-05). */
  readonly companyRoleCount: number;
  /** Active employments in the company. Always 0 until PPL-01 adds employees. */
  readonly activeEmploymentCount: number;
  /** The user's permissions from group roles. */
  readonly groupPermissions: ReadonlySet<PermissionCode>;
}

export interface Membership {
  /** May open the company's tenant context. */
  readonly canOpen: boolean;
  /** A member through a company role or an employment (ORG-03). */
  readonly member: boolean;
  /** Opens it only through `org.company.access_any` (audited as super-admin access). */
  readonly throughAccessAny: boolean;
}

/**
 * ORG-03 membership: an active company role assignment, an active employment (PPL-01), or a group
 * role granting `org.company.access_any`. Only the last one is audited as `tenant · access`.
 */
export function resolveMembership(input: MembershipInput): Membership {
  const member = input.companyRoleCount > 0 || input.activeEmploymentCount > 0;
  const accessAny = input.groupPermissions.has('org.company.access_any');
  return { canOpen: member || accessAny, member, throughAccessAny: !member && accessAny };
}

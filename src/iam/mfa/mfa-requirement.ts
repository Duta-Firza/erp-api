import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';
import { DbContext } from '../../db/db-context';
import { companyRoleAssignments, groupRoleAssignments, roles } from '../../db/schema';
import type { RoleCode } from '../access/permission-catalog';

/** Company roles that require 2FA, in any company, active or archived (OPS-05). */
export const MFA_REQUIRED_COMPANY_ROLES = [
  'company_admin',
  'hr_admin',
] as const satisfies readonly RoleCode[];

/**
 * Who must use 2FA (OPS-05): a user with any group role assignment, or a `company_admin` or
 * `hr_admin` assignment in any company. Computed per request from the assignments, never stored,
 * so granting or removing a role takes effect on the next request. `MFA_ENFORCE_FOR_ADMINS=false`
 * (local experiments only) stops enforcing it.
 */
@Injectable()
export class MfaRequirement {
  constructor(
    private readonly db: DbContext,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** Whether the requirement is enforced (`MFA_ENFORCE_FOR_ADMINS`). */
  get enforced(): boolean {
    return this.env.MFA_ENFORCE_FOR_ADMINS;
  }

  /**
   * Whether the **signed-in** user's roles require 2FA. Company roles live in a tenant table, read
   * across companies in the self context (ADR 0009), so this needs the user's request context and
   * no open transaction.
   */
  async isRequiredForSignedInUser(userId: string): Promise<boolean> {
    const [group] = await this.db.executor
      .select({ id: groupRoleAssignments.id })
      .from(groupRoleAssignments)
      .where(eq(groupRoleAssignments.userId, userId))
      .limit(1);
    if (group !== undefined) {
      return true;
    }
    const [company] = await this.db.withSelf((tx) =>
      tx
        .select({ id: companyRoleAssignments.id })
        .from(companyRoleAssignments)
        .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
        .where(
          and(
            eq(companyRoleAssignments.userId, userId),
            inArray(roles.code, [...MFA_REQUIRED_COMPANY_ROLES]),
          ),
        )
        .limit(1),
    );
    return company !== undefined;
  }

  /**
   * Every user whose roles require 2FA, for the group user list. Company roles are read in each
   * company's tenant context; the caller passes every company (a Group Super Admin's view).
   */
  async requiredUserIds(companyIds: readonly string[]): Promise<Set<string>> {
    const required = new Set<string>();
    const group = await this.db.executor
      .select({ userId: groupRoleAssignments.userId })
      .from(groupRoleAssignments);
    for (const row of group) {
      required.add(row.userId);
    }
    for (const companyId of companyIds) {
      const rows = await this.db.withTenant(companyId, (tx) =>
        tx
          .select({ userId: companyRoleAssignments.userId })
          .from(companyRoleAssignments)
          .innerJoin(roles, eq(roles.id, companyRoleAssignments.roleId))
          .where(
            and(
              eq(companyRoleAssignments.companyId, companyId),
              inArray(roles.code, [...MFA_REQUIRED_COMPANY_ROLES]),
            ),
          ),
      );
      for (const row of rows) {
        required.add(row.userId);
      }
    }
    return required;
  }
}

/** The restriction rule: required and enforced, and no active 2FA yet. */
export function mfaSetupRequired(state: {
  readonly enforced: boolean;
  readonly required: boolean;
  readonly enabled: boolean;
}): boolean {
  return state.enforced && state.required && !state.enabled;
}

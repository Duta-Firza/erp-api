import { Injectable } from '@nestjs/common';
import { eq, inArray } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { groupRoleAssignments, rolePermissions, roles } from '../../db/schema';
import { GROUP_SUPER_ADMIN, isRoleCode, type RoleCode } from './permission-catalog';
import {
  type EffectivePermissions,
  type HeldRole,
  resolvePermissions,
} from './permission-resolution';

/**
 * Resolves what a user may do (IAM-05), per request, from the role assignments and the synced
 * `role_permissions`. Changes therefore take effect on the next request.
 */
@Injectable()
export class AccessService {
  constructor(private readonly db: DbContext) {}

  /** The user's group roles with their stored permissions. */
  async groupRoles(userId: string): Promise<HeldRole[]> {
    const rows = await this.db.executor
      .select({ roleId: roles.id, code: roles.code })
      .from(groupRoleAssignments)
      .innerJoin(roles, eq(roles.id, groupRoleAssignments.roleId))
      .where(eq(groupRoleAssignments.userId, userId));
    return this.withPermissions(rows);
  }

  /** Attaches each role's permission codes. Unknown role codes (not in the catalog) are dropped. */
  async withPermissions(rows: readonly { roleId: string; code: string }[]): Promise<HeldRole[]> {
    const known = rows.filter((row): row is { roleId: string; code: RoleCode } =>
      isRoleCode(row.code),
    );
    const byRole = await this.permissionsByRole(known.map((row) => row.roleId));
    return known.map((row) => ({ code: row.code, permissions: byRole.get(row.roleId) ?? [] }));
  }

  /** The stored permission codes of each role. */
  async permissionsByRole(roleIds: readonly string[]): Promise<Map<string, string[]>> {
    const byRole = new Map<string, string[]>();
    if (roleIds.length === 0) {
      return byRole;
    }
    const mapped = await this.db.executor
      .select({ roleId: rolePermissions.roleId, permissionCode: rolePermissions.permissionCode })
      .from(rolePermissions)
      .where(inArray(rolePermissions.roleId, [...new Set(roleIds)]));
    for (const row of mapped) {
      byRole.set(row.roleId, [...(byRole.get(row.roleId) ?? []), row.permissionCode]);
    }
    return byRole;
  }

  /** Whether the user holds the Group Super Admin role. */
  async isGroupSuperAdmin(userId: string): Promise<boolean> {
    return (await this.groupRoles(userId)).some((role) => role.code === GROUP_SUPER_ADMIN);
  }

  /** Effective permissions outside any tenant: group roles only. */
  async groupPermissions(userId: string): Promise<EffectivePermissions> {
    return resolvePermissions(await this.groupRoles(userId));
  }
}

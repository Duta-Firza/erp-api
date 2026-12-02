import {
  isPermissionCode,
  PERMISSION_CODES,
  type PermissionCode,
  permissionScope,
  type RoleCode,
  SYSTEM_ROLES,
} from './permission-catalog';

/** A role the user holds, with the permission codes stored for it in `role_permissions`. */
export interface HeldRole {
  readonly code: RoleCode;
  readonly permissions: readonly string[];
}

export interface EffectivePermissions {
  /** From group roles. Applies everywhere: group endpoints, and every company. */
  readonly group: ReadonlySet<PermissionCode>;
  /** In the active company: its company roles plus the company permissions of group roles. */
  readonly company: ReadonlySet<PermissionCode>;
}

/**
 * The permission rules of IAM-05:
 *
 * - `group_super_admin` holds every permission in the catalog, including future ones.
 * - A group role's permissions apply to group endpoints and, for `company` permissions, in every
 *   company.
 * - A company role counts only in the company it was assigned in (the caller passes only the active
 *   company's roles), and never grants a `group` permission.
 */
export function resolvePermissions(
  groupRoles: readonly HeldRole[],
  activeCompanyRoles: readonly HeldRole[] = [],
): EffectivePermissions {
  const group = new Set<PermissionCode>();
  for (const role of groupRoles) {
    const definition = SYSTEM_ROLES[role.code];
    if (definition.scope !== 'group') {
      continue;
    }
    if (definition.permissions === 'all') {
      for (const code of PERMISSION_CODES) {
        group.add(code);
      }
      continue;
    }
    for (const code of role.permissions) {
      if (isPermissionCode(code)) {
        group.add(code);
      }
    }
  }

  const company = new Set<PermissionCode>();
  for (const code of group) {
    if (permissionScope(code) === 'company') {
      company.add(code);
    }
  }
  for (const role of activeCompanyRoles) {
    if (SYSTEM_ROLES[role.code].scope !== 'company') {
      continue;
    }
    for (const code of role.permissions) {
      if (isPermissionCode(code) && permissionScope(code) === 'company') {
        company.add(code);
      }
    }
  }
  return { group, company };
}

/**
 * Whether `code` is granted. Outside a tenant only group roles count. Inside a tenant, a company
 * permission may also come from the active company's roles; a group permission still needs a group
 * role.
 */
export function isGranted(
  permissions: EffectivePermissions,
  code: PermissionCode,
  inTenant: boolean,
): boolean {
  if (!inTenant || permissionScope(code) === 'group') {
    return permissions.group.has(code);
  }
  return permissions.company.has(code);
}

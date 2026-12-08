/**
 * The permission catalog and the system roles (IAM-05). This file is the source of truth: at startup
 * the API syncs the `permissions`, `roles` and `role_permissions` tables to it. Later features add
 * their permissions here, each in its own spec.
 *
 * Codes are `<module>.<resource>.<action>`. A `group` permission can only come from a group role. A
 * `company` permission comes from a company role in the active company, or from a group role (then it
 * applies in every company).
 */
export const PERMISSION_SCOPES = ['group', 'company'] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

export const PERMISSION_MODULES = [
  'iam',
  'org',
  'people',
  'platform',
  'attendance',
  'approvals',
  'leave',
] as const;
export type PermissionModule = (typeof PERMISSION_MODULES)[number];

export interface PermissionDefinition {
  readonly scope: PermissionScope;
  readonly description: string;
}

export const PERMISSIONS = {
  'org.group_settings.read': { scope: 'group', description: 'Read group settings' },
  'org.group_settings.update': { scope: 'group', description: 'Update group settings' },
  'org.company.read': { scope: 'company', description: 'Read company profiles' },
  'org.company.create': { scope: 'group', description: 'Create companies' },
  'org.company.update': { scope: 'group', description: 'Update companies' },
  'org.company.archive': { scope: 'group', description: 'Archive and unarchive companies' },
  'org.company.access_any': {
    scope: 'group',
    description: "Open any company's tenant context (audited)",
  },
  'iam.user.read': {
    scope: 'group',
    description: "Search users across the group and view a user's companies and sessions",
  },
  'iam.user.manage': {
    scope: 'group',
    description: "Revoke a user's sessions, and disable or enable an account",
  },
  'iam.user_mfa.reset': {
    scope: 'group',
    description: "Reset another user's two-factor authentication",
  },
  'iam.role.read': { scope: 'company', description: 'View roles and their permissions' },
  'iam.role_assignment.read': {
    scope: 'company',
    description: 'View who holds which role in the company',
  },
  'iam.role_assignment.manage': {
    scope: 'company',
    description: 'Assign and remove company roles',
  },
  'iam.group_role_assignment.manage': {
    scope: 'group',
    description: 'Assign and remove group roles',
  },
  'platform.audit_log.read': { scope: 'company', description: 'View the audit log' },
  'platform.system_status.read': {
    scope: 'group',
    description: 'View the system status: dependencies, queues, scheduled jobs and versions',
  },
  'platform.feedback.read': {
    scope: 'group',
    description: 'Read the feedback inbox and its screenshots',
  },
  'platform.feedback.manage': {
    scope: 'group',
    description: "Change a feedback item's status and admin note",
  },
  'org.company_settings.read': {
    scope: 'company',
    description: 'Read the company settings (work week, timezone, default language)',
  },
  'org.company_settings.update': { scope: 'company', description: 'Update the company settings' },
  'org.work_location.read': { scope: 'company', description: 'List and view work locations' },
  'org.work_location.manage': {
    scope: 'company',
    description: 'Create, update, archive and restore work locations',
  },
  'org.department.read': { scope: 'company', description: 'View the department tree' },
  'org.department.manage': {
    scope: 'company',
    description: 'Create, update, move, archive and restore departments',
  },
  'org.position.read': { scope: 'company', description: 'View positions and job levels' },
  'org.position.manage': { scope: 'company', description: 'Manage positions and job levels' },
  'people.employee.read': { scope: 'company', description: 'List and view employees' },
  'people.employee.manage': {
    scope: 'company',
    description: 'Create and update employees, change their positions and end employments',
  },
  'iam.invitation.manage': {
    scope: 'company',
    description: 'Send, resend, revoke and list account invitations',
  },
  'people.directory.read': {
    scope: 'company',
    description: 'Browse the employee directory and view public profiles',
  },
  'attendance.holiday.read': {
    scope: 'company',
    description: "View the company's holiday calendar",
  },
  'attendance.holiday.manage': {
    scope: 'company',
    description:
      'Add, edit, archive and restore company holidays, and set the observance of group holidays',
  },
  'attendance.national_holiday.manage': {
    scope: 'group',
    description: 'Manage the group calendar of national holidays and collective leave',
  },
  'attendance.schedule.read': {
    scope: 'company',
    description: 'List and view work schedules and their assignments',
  },
  'attendance.schedule.manage': {
    scope: 'company',
    description: 'Create, edit, archive and restore work schedules, assign them, make the default',
  },
  'attendance.policy.read': { scope: 'company', description: 'Read the attendance policy' },
  'attendance.policy.update': { scope: 'company', description: 'Update the attendance policy' },
  'attendance.event.create': {
    scope: 'company',
    description: 'Clock in and out, and accept the location notice',
  },
  'attendance.event.manage': {
    scope: 'company',
    description:
      "Record a missing clock-out on an employee's incomplete day, and apply attendance " +
      'corrections directly, with a note',
  },
  'attendance.correction.create': {
    scope: 'company',
    description: 'Preview, request and withdraw corrections of my own attendance',
  },
  'attendance.day.recompute': {
    scope: 'company',
    description: 'Recompute the daily attendance of employees over a date range',
  },
  'attendance.record.read': {
    scope: 'company',
    description: "Read the whole company's attendance: the team view, the map and anyone's days",
  },
  'attendance.report.read': {
    scope: 'company',
    description: 'View the attendance reports: the recap, the daily rows and the clock events',
  },
  'attendance.report.export': {
    scope: 'company',
    description:
      'Export the attendance reports to XLSX or CSV, with coordinates in the events view',
  },
  'approvals.flow.read': {
    scope: 'company',
    description: 'View the approval flows of each request type',
  },
  'approvals.flow.manage': {
    scope: 'company',
    description: 'Edit, reset and try the approval flows',
  },
  'approvals.request.read': {
    scope: 'company',
    description: 'View every approval in the company and its history',
  },
  'approvals.request.manage': {
    scope: 'company',
    description: 'Reassign the current step of a pending approval',
  },
  'leave.type.read': {
    scope: 'company',
    description: 'View leave types, their policies, the templates and the leave settings',
  },
  'leave.type.manage': {
    scope: 'company',
    description:
      'Create, edit, archive, restore and review leave types; edit policies and leave settings',
  },
  'leave.balance.read': {
    scope: 'company',
    description: "Read anyone's leave balances and ledger, and the reconciliation results",
  },
  'leave.balance.adjust': {
    scope: 'company',
    description:
      'Adjust balances, grant leave in bulk, import opening balances and run the reconciliation',
  },
  'leave.request.create': {
    scope: 'company',
    description:
      'Request leave, upload its attachment, withdraw it and ask to cancel an approved leave',
  },
  'leave.record.read': {
    scope: 'company',
    description: 'Read every leave request of the company, with its reason and attachment',
  },
  'leave.request.manage': {
    scope: 'company',
    description: 'Record leave for an employee and cancel any leave request',
  },
  'leave.report.export': {
    scope: 'company',
    description: 'Export the leave balances, requests and ledger to XLSX or CSV',
  },
} as const satisfies Record<string, PermissionDefinition>;

export type PermissionCode = keyof typeof PERMISSIONS;
export const PERMISSION_CODES = Object.keys(PERMISSIONS).sort() as [
  PermissionCode,
  ...PermissionCode[],
];

export interface RoleDefinition {
  readonly scope: PermissionScope;
  /** `'all'`: every permission, including future ones (the Group Super Admin wildcard). */
  readonly permissions: 'all' | readonly PermissionCode[];
  /** Implicit roles are never stored as assignments (`employee` comes from employment, PPL-01). */
  readonly implicit?: true;
}

export const SYSTEM_ROLES = {
  group_super_admin: { scope: 'group', permissions: 'all' },
  company_admin: {
    scope: 'company',
    permissions: [
      'org.company.read',
      'iam.role.read',
      'iam.role_assignment.read',
      'iam.role_assignment.manage',
      'platform.audit_log.read',
      'org.company_settings.read',
      'org.company_settings.update',
      'org.work_location.read',
      'org.work_location.manage',
      'org.department.read',
      'org.department.manage',
      'org.position.read',
      'org.position.manage',
      'people.employee.read',
      'people.employee.manage',
      'iam.invitation.manage',
      'people.directory.read',
      'attendance.holiday.read',
      'attendance.holiday.manage',
      'attendance.schedule.read',
      'attendance.schedule.manage',
      'attendance.policy.read',
      'attendance.policy.update',
      'attendance.day.recompute',
      'attendance.record.read',
      'attendance.report.read',
      'attendance.report.export',
      'attendance.event.manage',
      'approvals.flow.read',
      'approvals.flow.manage',
      'approvals.request.read',
      'approvals.request.manage',
      'leave.type.read',
      'leave.type.manage',
      'leave.balance.read',
      'leave.balance.adjust',
      'leave.record.read',
      'leave.request.manage',
      'leave.report.export',
    ],
  },
  hr_admin: {
    scope: 'company',
    permissions: [
      'org.company.read',
      'iam.role.read',
      'iam.role_assignment.read',
      'org.company_settings.read',
      'org.work_location.read',
      'org.department.read',
      'org.position.read',
      'org.position.manage',
      'people.employee.read',
      'people.employee.manage',
      'iam.invitation.manage',
      'people.directory.read',
      'attendance.holiday.read',
      'attendance.holiday.manage',
      'attendance.schedule.read',
      'attendance.schedule.manage',
      'attendance.policy.read',
      'attendance.policy.update',
      'attendance.day.recompute',
      'attendance.record.read',
      'attendance.report.read',
      'attendance.report.export',
      'attendance.event.manage',
      'approvals.flow.read',
      'approvals.flow.manage',
      'approvals.request.read',
      'approvals.request.manage',
      'leave.type.read',
      'leave.type.manage',
      'leave.balance.read',
      'leave.balance.adjust',
      'leave.record.read',
      'leave.request.manage',
      'leave.report.export',
    ],
  },
  /**
   * Implicit for active employees (PPL-01). ORG-04 and ORG-07: employees can see the work
   * locations and read the company settings. PPL-03: the directory, and the department tree for
   * its department filter (ORG-05). ATT-01: the company holiday calendar. ATT-04: clocking in and
   * out. ATT-12: asking for attendance corrections.
   */
  employee: {
    scope: 'company',
    permissions: [
      'org.company_settings.read',
      'org.work_location.read',
      'org.department.read',
      'people.directory.read',
      'attendance.holiday.read',
      'attendance.event.create',
      'attendance.correction.create',
      'leave.request.create',
    ],
    implicit: true,
  },
} as const satisfies Record<string, RoleDefinition>;

export type RoleCode = keyof typeof SYSTEM_ROLES;
export const ROLE_CODES = Object.keys(SYSTEM_ROLES) as [RoleCode, ...RoleCode[]];

export const GROUP_SUPER_ADMIN: RoleCode = 'group_super_admin';
export const COMPANY_ADMIN: RoleCode = 'company_admin';

/** Group roles that can be assigned (`group_role_assignments`). */
export const GROUP_ROLE_CODES = ['group_super_admin'] as const satisfies readonly RoleCode[];
export type GroupRoleCode = (typeof GROUP_ROLE_CODES)[number];

/** Company roles that can be assigned (`company_role_assignments`). `employee` is implicit. */
export const ASSIGNABLE_COMPANY_ROLE_CODES = [
  'company_admin',
  'hr_admin',
] as const satisfies readonly RoleCode[];
export type AssignableCompanyRoleCode = (typeof ASSIGNABLE_COMPANY_ROLE_CODES)[number];

export function isPermissionCode(value: string): value is PermissionCode {
  return Object.hasOwn(PERMISSIONS, value);
}

export function isRoleCode(value: string): value is RoleCode {
  return Object.hasOwn(SYSTEM_ROLES, value);
}

export function permissionScope(code: PermissionCode): PermissionScope {
  return PERMISSIONS[code].scope;
}

export function permissionModule(code: PermissionCode): PermissionModule {
  return code.slice(0, code.indexOf('.')) as PermissionModule;
}

/** The permissions a role grants, with the wildcard expanded to the current catalog. */
export function rolePermissions(code: RoleCode): readonly PermissionCode[] {
  const permissions: RoleDefinition['permissions'] = SYSTEM_ROLES[code].permissions;
  return permissions === 'all' ? PERMISSION_CODES : permissions;
}

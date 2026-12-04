import { describe, expect, it } from 'vitest';
import {
  PERMISSION_CODES,
  PERMISSIONS,
  permissionModule,
  ROLE_CODES,
  type RoleDefinition,
  rolePermissions,
  SYSTEM_ROLES,
} from './permission-catalog';
import { type HeldRole, isGranted, resolvePermissions } from './permission-resolution';

const held = (code: HeldRole['code']): HeldRole => ({ code, permissions: rolePermissions(code) });

describe('permission catalog', () => {
  it('uses <module>.<resource>.<action> codes with known modules', () => {
    for (const code of PERMISSION_CODES) {
      expect(code).toMatch(/^[a-z][a-z_]*\.[a-z][a-z_]*\.[a-z][a-z_]*$/);
      expect(['iam', 'org', 'people', 'platform', 'attendance', 'approvals', 'leave']).toContain(
        permissionModule(code),
      );
    }
  });

  it('maps company roles to company permissions only', () => {
    for (const code of ROLE_CODES) {
      const role: RoleDefinition = SYSTEM_ROLES[code];
      if (role.scope === 'company' && role.permissions !== 'all') {
        for (const permission of role.permissions) {
          expect(PERMISSIONS[permission].scope, `${code} → ${permission}`).toBe('company');
        }
      }
    }
  });

  it('matches the approved system roles of IAM-05, ORG-04 to ORG-07, PPL-01, IAM-03, PPL-03, ATT, APR and LEV', () => {
    expect(rolePermissions('company_admin')).toEqual([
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
    ]);
    expect(rolePermissions('hr_admin')).toEqual([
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
    ]);
    expect(rolePermissions('employee')).toEqual([
      'org.company_settings.read',
      'org.work_location.read',
      'org.department.read',
      'people.directory.read',
      'attendance.holiday.read',
      'attendance.event.create',
      'attendance.correction.create',
      'leave.request.create',
    ]);
    expect(rolePermissions('group_super_admin')).toEqual(PERMISSION_CODES);
  });
});

describe('resolvePermissions', () => {
  it('gives the Group Super Admin every permission, group and company', () => {
    const permissions = resolvePermissions([{ code: 'group_super_admin', permissions: [] }]);
    expect([...permissions.group].sort()).toEqual(PERMISSION_CODES);
    for (const code of PERMISSION_CODES) {
      expect(isGranted(permissions, code, false)).toBe(true);
      expect(isGranted(permissions, code, true)).toBe(true);
    }
  });

  it('grants company permissions from a company role in the active company only', () => {
    const permissions = resolvePermissions([], [held('hr_admin')]);
    expect(isGranted(permissions, 'iam.role.read', true)).toBe(true);
    expect(isGranted(permissions, 'iam.role_assignment.manage', true)).toBe(false);
    // Outside a tenant, company roles do not count.
    expect(isGranted(permissions, 'iam.role.read', false)).toBe(false);
  });

  it('does not count a role from another company (the caller passes the active company only)', () => {
    const elsewhere = resolvePermissions([], []);
    expect(isGranted(elsewhere, 'org.company.read', true)).toBe(false);
  });

  it('applies a company permission granted by a group role in every company', () => {
    const permissions = resolvePermissions([{ code: 'group_super_admin', permissions: [] }], []);
    expect(isGranted(permissions, 'platform.audit_log.read', true)).toBe(true);
  });

  it('never grants a group permission through a company role', () => {
    const forged: HeldRole = { code: 'company_admin', permissions: ['org.company.create'] };
    const permissions = resolvePermissions([], [forged]);
    expect(isGranted(permissions, 'org.company.create', true)).toBe(false);
    expect(isGranted(permissions, 'org.company.create', false)).toBe(false);
  });

  it('ignores a company role passed as a group role, and unknown codes', () => {
    const permissions = resolvePermissions([
      held('company_admin'),
      { code: 'group_super_admin', permissions: ['x.y.z'] },
    ]);
    expect(permissions.group.has('iam.role.read')).toBe(true);
    expect(permissions.group.size).toBe(PERMISSION_CODES.length);
    const onlyCompanyRole = resolvePermissions([held('company_admin')]);
    expect(onlyCompanyRole.group.size).toBe(0);
  });
});

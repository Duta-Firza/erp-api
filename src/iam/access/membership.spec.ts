import { describe, expect, it } from 'vitest';
import { resolveMembership } from './membership';
import type { PermissionCode } from './permission-catalog';

const none = new Set<PermissionCode>();
const accessAny = new Set<PermissionCode>(['org.company.access_any']);

describe('resolveMembership', () => {
  it('makes a company role holder a member', () => {
    expect(
      resolveMembership({ companyRoleCount: 1, activeEmploymentCount: 0, groupPermissions: none }),
    ).toEqual({
      canOpen: true,
      member: true,
      throughAccessAny: false,
    });
  });

  it('makes an active employee a member (PPL-01 seam)', () => {
    expect(
      resolveMembership({ companyRoleCount: 0, activeEmploymentCount: 1, groupPermissions: none })
        .member,
    ).toBe(true);
  });

  it('lets org.company.access_any open any company, flagged for the audit', () => {
    expect(
      resolveMembership({
        companyRoleCount: 0,
        activeEmploymentCount: 0,
        groupPermissions: accessAny,
      }),
    ).toEqual({
      canOpen: true,
      member: false,
      throughAccessAny: true,
    });
  });

  it('does not flag a super admin who is also a member', () => {
    expect(
      resolveMembership({
        companyRoleCount: 1,
        activeEmploymentCount: 0,
        groupPermissions: accessAny,
      }).throughAccessAny,
    ).toBe(false);
  });

  it('refuses everybody else', () => {
    expect(
      resolveMembership({ companyRoleCount: 0, activeEmploymentCount: 0, groupPermissions: none })
        .canOpen,
    ).toBe(false);
  });
});

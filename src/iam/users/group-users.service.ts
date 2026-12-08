import { Injectable } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import { notFoundProblem } from '../../common/problem/problems';
import type { UserStatus } from '../../db/schema';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { AccessService } from '../access/access.service';
import { type ActiveEmploymentSummary, EmploymentDirectory } from '../access/employment-directory';
import {
  ASSIGNABLE_COMPANY_ROLE_CODES,
  type AssignableCompanyRoleCode,
} from '../access/permission-catalog';
import { MfaService } from '../mfa/mfa.service';
import { MFA_REQUIRED_COMPANY_ROLES, MfaRequirement } from '../mfa/mfa-requirement';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { GroupRoleAssignmentsService } from '../roles/group-role-assignments.service';
import { toSessionView } from '../sessions/session.schemas';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from './users.service';

const ASSIGNABLE: readonly string[] = ASSIGNABLE_COMPANY_ROLE_CODES;
const MFA_ROLES: readonly string[] = MFA_REQUIRED_COMPANY_ROLES;

export type GroupUserMfaState = 'enabled' | 'required_missing' | 'off';

/**
 * The group user detail for the Group Super Admin (IAM-04): status, last login, companies and
 * active sessions. Company roles and active employments are read per company in that company's
 * tenant context (as in PPL-02), over the companies the caller can open (every company for a
 * Group Super Admin). Business tables get no group policy (ADR 0009).
 */
@Injectable()
export class GroupUsersService {
  constructor(
    private readonly users: UsersService,
    private readonly access: AccessService,
    private readonly openable: OpenableCompanies,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly employments: EmploymentDirectory,
    private readonly sessions: SessionsService,
    private readonly mfa: MfaService,
    private readonly mfaRequirement: MfaRequirement,
    private readonly groupRoles: GroupRoleAssignmentsService,
  ) {}

  /**
   * The group user list (ORG-02, IAM-04) with each user's 2FA state (OPS-05). Who requires 2FA is
   * read across every company the caller can open (every company for a Group Super Admin).
   */
  async list(query: {
    query?: string | undefined;
    status?: UserStatus | undefined;
    mfa?: GroupUserMfaState | undefined;
    limit: number;
    cursor?: string | undefined;
  }) {
    const callerId = currentUserId();
    const visible = callerId === null ? [] : (await this.openable.ofUser(callerId)).companies;
    const required = await this.mfaRequirement.requiredUserIds(
      visible.map(({ company }) => company.id),
    );
    const { mfa, ...rest } = query;
    const page = await this.users.search({
      ...rest,
      ...(mfa === undefined ? {} : { mfa: { state: mfa, requiredIds: [...required] } }),
    });
    return {
      data: page.data.map(({ mfaEnabled, ...row }) => ({
        ...row,
        lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
        mfa: mfaStateOf(mfaEnabled, required.has(row.id)),
      })),
      nextCursor: page.nextCursor,
    };
  }

  async detail(userId: string) {
    const user = await this.users.findById(userId);
    if (user === undefined) {
      throw notFoundProblem('No such user.');
    }
    const callerId = currentUserId();
    const visible = callerId === null ? [] : (await this.openable.ofUser(callerId)).companies;
    const companies = await Promise.all(
      visible.map(async ({ company }) => {
        const [roles, employment] = await Promise.all([
          this.companyRoles.rolesOf(user.id, company.id),
          this.employments.activeEmploymentSummary(user.id, company.id),
        ]);
        return {
          company: {
            id: company.id,
            code: company.code,
            displayName: company.displayName,
            status: company.status,
          },
          roles: roles
            .map((role) => role.code)
            .filter((code): code is AssignableCompanyRoleCode => ASSIGNABLE.includes(code))
            .sort(),
          employment: employment === null ? null : toEmployment(employment),
        };
      }),
    );
    const groupRoles = (await this.access.groupRoles(user.id)).map((role) => role.code).sort();
    const shown = companies.filter((item) => item.roles.length > 0 || item.employment !== null);
    const mfa = await this.mfa.activeOf(user.id);
    const activeSuperAdmins = await this.groupRoles.activeSuperAdminIds();
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      avatarUrl: await this.users.avatarUrl(user.avatarFileId),
      locale: user.locale,
      status: user.status,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
      createdAt: user.createdAt.toISOString(),
      groupRoles,
      companies: shown,
      sessions: (await this.sessions.activeOf(user.id)).map(toSessionView),
      mfa: {
        enabled: mfa !== undefined,
        required:
          groupRoles.length > 0 ||
          shown.some((item) => item.roles.some((role) => MFA_ROLES.includes(role))),
        enabledAt: mfa?.enabledAt?.toISOString() ?? null,
        viewerIsLastSuperAdmin:
          callerId !== null && activeSuperAdmins.length === 1 && activeSuperAdmins[0] === callerId,
      },
    };
  }
}

function mfaStateOf(enabled: boolean, required: boolean): GroupUserMfaState {
  if (enabled) {
    return 'enabled';
  }
  return required ? 'required_missing' : 'off';
}

function toEmployment(summary: ActiveEmploymentSummary) {
  return {
    id: summary.id,
    employeeNo: summary.employeeNo,
    joinDate: summary.joinDate,
    endDate: summary.endDate,
    departmentName: summary.departmentName,
    primaryPositionTitle: summary.primaryPositionTitle,
  };
}

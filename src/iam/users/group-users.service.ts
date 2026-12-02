import { Injectable } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import { notFoundProblem } from '../../common/problem/problems';
import { OpenableCompanies } from '../../org/tenant/openable-companies';
import { AccessService } from '../access/access.service';
import { type ActiveEmploymentSummary, EmploymentDirectory } from '../access/employment-directory';
import {
  ASSIGNABLE_COMPANY_ROLE_CODES,
  type AssignableCompanyRoleCode,
} from '../access/permission-catalog';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { toSessionView } from '../sessions/session.schemas';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from './users.service';

const ASSIGNABLE: readonly string[] = ASSIGNABLE_COMPANY_ROLE_CODES;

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
  ) {}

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
      groupRoles: (await this.access.groupRoles(user.id)).map((role) => role.code).sort(),
      companies: companies.filter((item) => item.roles.length > 0 || item.employment !== null),
      sessions: (await this.sessions.activeOf(user.id)).map(toSessionView),
    };
  }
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

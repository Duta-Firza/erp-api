import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { CompaniesService } from '../../org/companies/companies.service';
import { AccessService } from '../access/access.service';
import { EmploymentDirectory } from '../access/employment-directory';
import { resolvePermissions } from '../access/permission-resolution';
import { unauthenticated } from '../auth/auth.guard';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { RolesService } from '../roles/roles.service';
import { UsersService } from '../users/users.service';
import { MeResponseDto } from './me.schemas';

@ApiTags('me')
@Controller({ path: 'me', version: '1' })
export class MeController {
  constructor(
    private readonly users: UsersService,
    private readonly access: AccessService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly companies: CompaniesService,
    private readonly roles: RolesService,
    private readonly employments: EmploymentDirectory,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'The signed-in user',
    description:
      'Profile, group roles and permissions, and the companies the user can open. ' +
      'Display only: the API enforces every permission itself.',
  })
  @ZodResponse({ status: 200, type: MeResponseDto, description: 'The signed-in user.' })
  @ApiProblems({ 401: 'UNAUTHENTICATED: no valid session.' })
  async getMe() {
    const userId = currentUserId();
    const user = userId === null ? undefined : await this.users.findById(userId);
    if (user === undefined) {
      throw unauthenticated();
    }
    const groupRoles = await this.access.groupRoles(user.id);
    const { group } = resolvePermissions(groupRoles);

    // The user's own company roles and active employments, read across companies in the self
    // context (ADR 0009). An active employment adds the implicit employee role (PPL-01).
    const own = await this.companyRoles.ownAssignments();
    const employedIn = new Set(await this.employments.ownActiveEmploymentCompanyIds());
    const employeeRoleId = employedIn.size > 0 ? await this.roles.idOf('employee') : null;
    const permissionsByRole = await this.access.permissionsByRole([
      ...own.map((row) => row.roleId),
      ...(employeeRoleId === null ? [] : [employeeRoleId]),
    ]);
    const accessAny = group.has('org.company.access_any');
    const memberOf = [...new Set([...own.map((row) => row.companyId), ...employedIn])];
    const companies = accessAny
      ? await this.companies.all({ activeOnly: false })
      : (await this.companies.findMany(memberOf)).filter((company) => company.status === 'active');

    return {
      user: this.users.toSummary(user),
      groupRoles: groupRoles.map((role) => role.code).sort(),
      groupPermissions: [...group].sort(),
      companies: companies.map((company) => {
        const companyRoles = own
          .filter((row) => row.companyId === company.id)
          .map((row) => ({ code: row.code, permissions: permissionsByRole.get(row.roleId) ?? [] }));
        if (employeeRoleId !== null && employedIn.has(company.id)) {
          companyRoles.push({
            code: 'employee',
            permissions: permissionsByRole.get(employeeRoleId) ?? [],
          });
        }
        return {
          id: company.id,
          code: company.code,
          displayName: company.displayName,
          brandColor: company.brandColor,
          status: company.status,
          roles: [...new Set(companyRoles.map((role) => role.code))].sort(),
          permissions: [...resolvePermissions(groupRoles, companyRoles).company].sort(),
        };
      }),
    };
  }
}

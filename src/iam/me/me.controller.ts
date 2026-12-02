import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { CompaniesService } from '../../org/companies/companies.service';
import { AccessService } from '../access/access.service';
import { resolvePermissions } from '../access/permission-resolution';
import { unauthenticated } from '../auth/auth.guard';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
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

    // The user's own company roles, read across companies in the self context (ADR 0009).
    // PPL-01 adds the companies where the user has an active employment.
    const own = await this.companyRoles.ownAssignments();
    const permissionsByRole = await this.access.permissionsByRole(own.map((row) => row.roleId));
    const accessAny = group.has('org.company.access_any');
    const memberOf = [...new Set(own.map((row) => row.companyId))];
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

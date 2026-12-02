import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { ProblemException } from '../../common/problem/problem.exception';
import { MembershipService } from '../access/membership.service';
import {
  ASSIGNABLE_COMPANY_ROLE_CODES,
  type PermissionCode,
  ROLE_CODES,
  rolePermissions,
  SYSTEM_ROLES,
} from '../access/permission-catalog';
import { RequirePermission } from '../access/require-permission.decorator';
import { CompanyRoleAssignmentsService } from './company-role-assignments.service';
import {
  CompanyRoleAssignmentDto,
  CompanyRoleAssignmentListDto,
  CompanyRoleListDto,
  CreateCompanyRoleAssignmentDto,
  IdParamDto,
  ListCompanyRoleAssignmentsQueryDto,
} from './role.schemas';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';

/** The active company from the tenant guard. Only called on @TenantScoped() routes. */
function activeTenant() {
  const tenant = currentRequestContext()?.tenant;
  if (tenant === undefined || tenant === null) {
    throw new Error('No tenant context: the route must be @TenantScoped()');
  }
  return tenant;
}

/** Company roles and who holds them, in the active company (IAM-05). */
@ApiTags('company')
@TenantScoped()
@Controller({ version: '1' })
export class CompanyRolesController {
  constructor(
    private readonly assignments: CompanyRoleAssignmentsService,
    private readonly membership: MembershipService,
  ) {}

  @Get('roles')
  @RequirePermission('iam.role.read')
  @ApiOperation({ summary: 'List the company roles and their permissions' })
  @ZodResponse({ status: 200, type: CompanyRoleListDto, description: 'The system company roles.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs iam.role.read).` })
  listRoles() {
    const assignable = new Set<string>(ASSIGNABLE_COMPANY_ROLE_CODES);
    return {
      data: ROLE_CODES.filter((code) => SYSTEM_ROLES[code].scope === 'company').map((code) => ({
        code,
        permissions: [...rolePermissions(code)].sort() as PermissionCode[],
        assignable: assignable.has(code),
      })),
    };
  }

  @Get('role-assignments')
  @RequirePermission('iam.role_assignment.read')
  @ApiOperation({
    summary: 'List people with company roles',
    description: 'One entry per person, ordered by name, with all their roles in the company.',
  })
  @ZodResponse({ status: 200, type: CompanyRoleAssignmentListDto, description: 'One page.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs iam.role_assignment.read).` })
  listRoleAssignments(@Query() query: ListCompanyRoleAssignmentsQueryDto) {
    return this.assignments.listMembers(activeTenant().companyId, query);
  }

  @Post('role-assignments')
  @HttpCode(201)
  @RequirePermission('iam.role_assignment.manage')
  @ApiOperation({
    summary: 'Assign a company role to a member',
    description: 'Only members of the company (ORG-03) can receive a role.',
  })
  @ZodResponse({ status: 201, type: CompanyRoleAssignmentDto, description: 'Assigned.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs iam.role_assignment.manage).`,
    409: 'ROLE_ALREADY_ASSIGNED.',
    422: 'USER_NOT_MEMBER (field userId): the user is not a member of the company.',
  })
  async createRoleAssignment(@Body() body: CreateCompanyRoleAssignmentDto) {
    const { companyId } = activeTenant();
    if (!(await this.membership.canOpen(body.userId, companyId))) {
      throw new ProblemException({
        status: 422,
        code: 'USER_NOT_MEMBER',
        detail: 'The user is not a member of this company.',
        errors: [{ path: 'userId', code: 'USER_NOT_MEMBER', message: 'Not a member' }],
      });
    }
    const assignment = await this.assignments.assign(companyId, body.userId, body.roleCode);
    return {
      id: assignment.id,
      roleCode: assignment.roleCode,
      user: assignment.user,
      createdAt: assignment.createdAt,
      createdBy: assignment.createdBy,
    };
  }

  @Delete('role-assignments/:id')
  @HttpCode(204)
  @RequirePermission('iam.role_assignment.manage')
  @ApiOperation({
    summary: 'Remove a company role assignment',
    description: 'A Company Admin cannot remove the last Company Admin; a Group Super Admin can.',
  })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs iam.role_assignment.manage).`,
    404: 'NOT_FOUND: no such assignment in this company.',
    409: 'LAST_COMPANY_ADMIN: the last Company Admin cannot be removed.',
  })
  async deleteRoleAssignment(@Param() params: IdParamDto): Promise<void> {
    const tenant = activeTenant();
    await this.assignments.remove(
      tenant.companyId,
      { assignmentId: params.id },
      { allowLastAdmin: tenant.permissions.group.has('iam.role_assignment.manage') },
    );
  }
}

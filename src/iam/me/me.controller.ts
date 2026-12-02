import { Body, Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { CompaniesService } from '../../org/companies/companies.service';
import { FilesService } from '../../platform/storage/files.service';
import { AccessService } from '../access/access.service';
import { EmploymentDirectory } from '../access/employment-directory';
import { resolvePermissions } from '../access/permission-resolution';
import { PasswordChangeThrottle } from '../accounts/password-change-throttle';
import { PasswordsService } from '../accounts/passwords.service';
import { unauthenticated } from '../auth/auth.guard';
import { ChangePasswordDto } from '../auth/auth.schemas';
import { CompanyRoleAssignmentsService } from '../roles/company-role-assignments.service';
import { RolesService } from '../roles/roles.service';
import { UsersService } from '../users/users.service';
import { MeResponseDto, MeUserDto, UpdateMeDto } from './me.schemas';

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
    private readonly passwords: PasswordsService,
    private readonly changeThrottle: PasswordChangeThrottle,
    private readonly files: FilesService,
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
      user: await this.users.profile(user),
      groupRoles: groupRoles.map((role) => role.code).sort(),
      groupPermissions: [...group].sort(),
      companies: await Promise.all(
        companies.map(async (company) => {
          const companyRoles = own
            .filter((row) => row.companyId === company.id)
            .map((row) => ({
              code: row.code,
              permissions: permissionsByRole.get(row.roleId) ?? [],
            }));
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
            logoUrl: await this.files.imageUrl(company.logoFileId, 'company_logo', company.id),
            status: company.status,
            roles: [...new Set(companyRoles.map((role) => role.code))].sort(),
            permissions: [...resolvePermissions(groupRoles, companyRoles).company].sort(),
          };
        }),
      ),
    };
  }

  @Patch()
  @ApiOperation({
    summary: 'Update my profile',
    description:
      'Name, phone, language, photo and the directory phone setting, shared by every company ' +
      '(PPL-05). Returns the same user object as `GET /me`.',
  })
  @ZodResponse({ status: 200, type: MeUserDto, description: 'The updated profile.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422:
      'FILE_NOT_FOUND (avatarFileId: not a completed avatar upload of yours, or already used), ' +
      'or VALIDATION_FAILED (also for an empty body).',
  })
  async updateMe(@Body() body: UpdateMeDto) {
    const userId = currentUserId();
    if (userId === null) {
      throw unauthenticated();
    }
    return this.users.profile(await this.users.updateProfile(userId, body));
  }

  @Post('password')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change my password',
    description:
      'Checks the current password, sets the new one and signs out every **other** session. This ' +
      'session stays signed in. After 5 wrong current passwords within 15 minutes, changes are ' +
      'locked for 15 minutes.',
  })
  @ApiNoContentResponse({ description: 'Password changed.' })
  @ApiProblems({
    401: 'UNAUTHENTICATED: no valid session.',
    403: 'ORIGIN_NOT_ALLOWED: wrong Origin.',
    422:
      'CURRENT_PASSWORD_INVALID (currentPassword), PASSWORD_POLICY_VIOLATED (newPassword), or ' +
      'VALIDATION_FAILED.',
    429: 'TOO_MANY_ATTEMPTS: too many wrong current passwords. See Retry-After.',
    503: 'SERVICE_UNAVAILABLE: the throttle cannot be reached.',
  })
  async changeMyPassword(@Body() body: ChangePasswordDto): Promise<void> {
    const actor = currentRequestContext()?.actor;
    if (actor?.type !== 'user' || actor.sessionId === null) {
      throw unauthenticated();
    }
    const { userId, sessionId } = actor;
    await this.changeThrottle.guard(userId, () =>
      this.passwords.change(userId, sessionId, body.currentPassword, body.newPassword),
    );
  }
}

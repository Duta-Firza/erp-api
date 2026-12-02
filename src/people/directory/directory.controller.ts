import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import {
  activeCompanyId,
  currentRequestContext,
  currentUserId,
} from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { notFoundProblem } from '../../common/problem/problems';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import {
  DirectoryEmployeeParamDto,
  DirectoryListDto,
  DirectoryProfileDto,
  ListDirectoryQueryDto,
  MyTeamQueryDto,
  TeamListDto,
} from './directory.schemas';
import { type DirectoryCardView, DirectoryReader } from './directory-reader';
import { canSeeEmploymentFields, canSeeProfile } from './visibility';

const READ =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN (needs ' +
  'people.directory.read).';

function toCard(card: DirectoryCardView) {
  return {
    employeeId: card.employeeId,
    fullName: card.fullName,
    avatarUrl: card.avatarUrl,
    primaryPosition: card.primaryPosition,
    department: card.department,
  };
}

/** Whether the caller holds `people.employee.read` in the active company. */
function canReadEmployees(): boolean {
  return currentRequestContext()?.tenant?.permissions.company.has('people.employee.read') === true;
}

/** The active company's employee directory (PPL-03). */
@ApiTags('directory')
@TenantScoped()
@Controller({ path: 'directory', version: '1' })
export class DirectoryController {
  constructor(private readonly directory: DirectoryReader) {}

  @Get()
  @RequirePermission('people.directory.read')
  @ApiOperation({
    summary: 'Browse the directory',
    description:
      'Active employees of the company, by name. Public fields only. Role-only members are not ' +
      'listed.',
  })
  @ZodResponse({ status: 200, type: DirectoryListDto, description: 'One page.' })
  @ApiProblems({ 403: READ, 422: 'INVALID_CURSOR or VALIDATION_FAILED.' })
  async listDirectory(@Query() query: ListDirectoryQueryDto) {
    const page = await this.directory.list(activeCompanyId(), query);
    return { data: page.data.map(toCard), nextCursor: page.nextCursor };
  }

  @Get(':employeeId')
  @RequirePermission('people.directory.read')
  @ApiOperation({
    summary: 'View a profile',
    description:
      'Public fields for every member; `employment` only for the person, their managers (up to ' +
      '10 levels) and holders of people.employee.read; `phone` only when the person shows it. ' +
      'Ended employees are visible to holders of people.employee.read only.',
  })
  @ZodResponse({ status: 200, type: DirectoryProfileDto, description: 'The profile.' })
  @ApiProblems({
    403: READ,
    404: 'NOT_FOUND: no such employee here, or an ended one without people.employee.read.',
  })
  async getDirectoryProfile(@Param() params: DirectoryEmployeeParamDto) {
    const companyId = activeCompanyId();
    const profile = await this.directory.profile(companyId, params.employeeId);
    const readAll = canReadEmployees();
    if (
      profile === undefined ||
      !canSeeProfile(profile.employee.status, { canReadEmployees: readAll })
    ) {
      throw notFoundProblem('No such employee in the directory.');
    }
    const userId = currentUserId();
    const viewerEmployeeId =
      userId === null ? undefined : await this.directory.activeEmployeeIdOf(companyId, userId);
    const showEmployment = canSeeEmploymentFields(
      { employeeId: viewerEmployeeId ?? null, canReadEmployees: readAll },
      profile.employee.id,
      profile.managerChain,
    );
    const { employee } = profile;
    return {
      ...toCard(profile.card),
      status: employee.status,
      email: profile.email,
      ...(profile.phone === null ? {} : { phone: profile.phone }),
      positions: profile.positions,
      departmentPath: profile.departmentPath,
      workLocation: profile.workLocation,
      manager: profile.manager === null ? null : toCard(profile.manager),
      directReports: profile.directReports.map(toCard),
      employment: showEmployment
        ? {
            employeeNo: employee.employeeNo,
            employmentType: employee.employmentType,
            workArrangement: employee.workArrangement,
            joinDate: employee.joinDate,
            contractEndDate: employee.contractEndDate,
          }
        : null,
    };
  }
}

/** The caller's reports in the active company (PPL-03 "Tim saya"). */
@ApiTags('me')
@TenantScoped()
@Controller({ path: 'me/team', version: '1' })
export class MyTeamController {
  constructor(private readonly directory: DirectoryReader) {}

  @Get()
  @RequirePermission('people.directory.read')
  @ApiOperation({
    summary: 'My team',
    description:
      'The caller’s active reports in the active company: direct ones, or with include=all also ' +
      'the indirect ones (up to 10 levels). Empty without an employment or reports.',
  })
  @ZodResponse({ status: 200, type: TeamListDto, description: 'The reports.' })
  @ApiProblems({ 403: READ, 422: 'VALIDATION_FAILED.' })
  async getMyTeam(@Query() query: MyTeamQueryDto) {
    const companyId = activeCompanyId();
    const userId = currentUserId();
    const managerId =
      userId === null ? undefined : await this.directory.activeEmployeeIdOf(companyId, userId);
    if (managerId === undefined) {
      return { data: [] };
    }
    const team = await this.directory.team(companyId, managerId, query.include);
    return {
      data: team.map((member) => ({
        ...toCard(member.card),
        isDirect: member.isDirect,
        employmentType: member.employee.employmentType,
        contractEndDate: member.employee.contractEndDate,
      })),
    };
  }
}

import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { CompanyRoleAssignmentsService } from '../../iam/roles/company-role-assignments.service';
import { FilesService } from '../../platform/storage/files.service';
import { CompaniesService } from './companies.service';
import {
  ArchiveCompanyDto,
  AssignCompanyAdminDto,
  CompanyAdminDto,
  CompanyAdminListDto,
  CompanyAdminParamDto,
  CompanyDto,
  CompanyIdParamDto,
  CompanyListDto,
  CreateCompanyDto,
  ListCompaniesQueryDto,
  PageQueryDto,
  UpdateCompanyDto,
} from './company.schemas';
import { companyLogoUrl, toCompany, toCompanyAdmin, toCompanySummary } from './company-response';

const NOT_FOUND = 'NOT_FOUND: no such company.';

/** Company management for the Group Super Admin (ORG-02). */
@ApiTags('group')
@Controller({ path: 'group/companies', version: '1' })
export class CompaniesController {
  constructor(
    private readonly companies: CompaniesService,
    private readonly companyRoles: CompanyRoleAssignmentsService,
    private readonly files: FilesService,
  ) {}

  private async detail(id: string) {
    const view = await this.companies.detail(id);
    return toCompany(view, await companyLogoUrl(this.files, view.company));
  }

  @Get()
  @RequirePermission('org.company.read')
  @ApiOperation({ summary: 'List companies', description: 'Ordered by code.' })
  @ZodResponse({ status: 200, type: CompanyListDto, description: 'One page.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs org.company.read from a group role.' })
  async listCompanies(@Query() query: ListCompaniesQueryDto) {
    const page = await this.companies.list(query);
    return {
      data: await Promise.all(
        page.data.map(async (row) =>
          toCompanySummary(row.company, row.parent, await companyLogoUrl(this.files, row.company)),
        ),
      ),
      nextCursor: page.nextCursor,
    };
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('org.company.create')
  @ApiOperation({ summary: 'Create a company' })
  @ZodResponse({ status: 201, type: CompanyDto, description: 'Created, active.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.company.create.',
    422:
      'COMPANY_CODE_INVALID, COMPANY_CODE_RESERVED or COMPANY_CODE_TAKEN (field code), ' +
      'COMPANY_PARENT_NOT_FOUND (field parentCompanyId), COMPANY_TAX_ID_TAKEN (field taxId), ' +
      'or VALIDATION_FAILED.',
  })
  async createCompany(@Body() body: CreateCompanyDto) {
    const company = await this.companies.create(body);
    return this.detail(company.id);
  }

  @Get(':id')
  @RequirePermission('org.company.read')
  @ApiOperation({ summary: 'Get a company with its parent and children' })
  @ZodResponse({ status: 200, type: CompanyDto, description: 'The company.' })
  @ApiProblems({ 403: 'FORBIDDEN: needs org.company.read from a group role.', 404: NOT_FOUND })
  async getGroupCompany(@Param() params: CompanyIdParamDto) {
    return this.detail(params.id);
  }

  @Patch(':id')
  @RequirePermission('org.company.update')
  @ApiOperation({
    summary: 'Update a company',
    description:
      'Any field except the code. `logoFileId` sets or (null) removes the logo; the previous ' +
      'logo is deleted.',
  })
  @ZodResponse({ status: 200, type: CompanyDto, description: 'The updated company.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.company.update.',
    404: NOT_FOUND,
    422:
      'COMPANY_CODE_IMMUTABLE (field code), COMPANY_PARENT_CYCLE or COMPANY_PARENT_NOT_FOUND ' +
      '(field parentCompanyId), COMPANY_TAX_ID_TAKEN (field taxId), FILE_NOT_FOUND (field ' +
      'logoFileId), or VALIDATION_FAILED.',
  })
  async updateCompany(@Param() params: CompanyIdParamDto, @Body() body: UpdateCompanyDto) {
    await this.companies.update(params.id, body);
    return this.detail(params.id);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('org.company.archive')
  @ApiOperation({
    summary: 'Archive a company',
    description: 'Members lose access; data is kept. Child companies stay active.',
  })
  @ZodResponse({ status: 200, type: CompanyDto, description: 'Archived.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.company.archive.',
    404: NOT_FOUND,
    409: 'COMPANY_ALREADY_ARCHIVED.',
    422: 'COMPANY_CONFIRM_CODE_MISMATCH (field confirmCode).',
  })
  async archiveCompany(@Param() params: CompanyIdParamDto, @Body() body: ArchiveCompanyDto) {
    await this.companies.archive(params.id, body.confirmCode);
    return this.detail(params.id);
  }

  @Post(':id/unarchive')
  @HttpCode(200)
  @RequirePermission('org.company.archive')
  @ApiOperation({ summary: 'Unarchive a company' })
  @ZodResponse({ status: 200, type: CompanyDto, description: 'Active again.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs org.company.archive.',
    404: NOT_FOUND,
    409: 'COMPANY_NOT_ARCHIVED.',
  })
  async unarchiveCompany(@Param() params: CompanyIdParamDto) {
    await this.companies.unarchive(params.id);
    return this.detail(params.id);
  }

  @Get(':id/admins')
  @RequirePermission('iam.role_assignment.manage')
  @ApiOperation({ summary: 'List the Company Admins of a company' })
  @ZodResponse({ status: 200, type: CompanyAdminListDto, description: 'One page.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.role_assignment.manage from a group role.',
    404: NOT_FOUND,
  })
  async listCompanyAdmins(@Param() params: CompanyIdParamDto, @Query() query: PageQueryDto) {
    await this.companies.require(params.id);
    const page = await this.companyRoles.listByRole(params.id, 'company_admin', query);
    return { data: page.data.map(toCompanyAdmin), nextCursor: page.nextCursor };
  }

  @Post(':id/admins')
  @HttpCode(201)
  @RequirePermission('iam.role_assignment.manage')
  @ApiOperation({
    summary: 'Assign a Company Admin',
    description: 'The user must exist. Audited with the company.',
  })
  @ZodResponse({ status: 201, type: CompanyAdminDto, description: 'Assigned.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.role_assignment.manage from a group role.',
    404: NOT_FOUND,
    409: 'ROLE_ALREADY_ASSIGNED: the user is already a Company Admin there.',
    422: 'USER_NOT_FOUND (field userId).',
  })
  async assignCompanyAdmin(
    @Param() params: CompanyIdParamDto,
    @Body() body: AssignCompanyAdminDto,
  ) {
    await this.companies.require(params.id);
    return toCompanyAdmin(await this.companyRoles.assign(params.id, body.userId, 'company_admin'));
  }

  @Delete(':id/admins/:userId')
  @HttpCode(204)
  @RequirePermission('iam.role_assignment.manage')
  @ApiOperation({
    summary: 'Remove a Company Admin',
    description: 'A Group Super Admin may remove the last one (the UI warns first).',
  })
  @ApiNoContentResponse({ description: 'Removed.' })
  @ApiProblems({
    403: 'FORBIDDEN: needs iam.role_assignment.manage from a group role.',
    404: 'NOT_FOUND: no such company, or the user is not a Company Admin there.',
  })
  async removeCompanyAdmin(@Param() params: CompanyAdminParamDto): Promise<void> {
    await this.companies.require(params.id);
    await this.companyRoles.remove(
      params.id,
      { userId: params.userId, roleCode: 'company_admin' },
      { allowLastAdmin: true },
    );
  }
}

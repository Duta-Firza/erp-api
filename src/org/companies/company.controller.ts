import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { currentRequestContext } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { FilesService } from '../../platform/storage/files.service';
import { CompaniesService } from './companies.service';
import { CompanyDto } from './company.schemas';
import { companyLogoUrl, toCompany } from './company-response';

/** The active company's profile, read-only (ORG-02, ORG-03). */
@ApiTags('company')
@TenantScoped()
@Controller({ path: 'company', version: '1' })
export class CompanyController {
  constructor(
    private readonly companies: CompaniesService,
    private readonly files: FilesService,
  ) {}

  @Get()
  @RequirePermission('org.company.read')
  @ApiOperation({ summary: "The active company's profile", description: 'Needs X-Company-Id.' })
  @ZodResponse({ status: 200, type: CompanyDto, description: 'The active company.' })
  @ApiProblems({
    403: 'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN.',
  })
  async getCompany() {
    const companyId = currentRequestContext()?.tenant?.companyId;
    if (companyId === undefined) {
      throw new Error('No tenant context: the route must be @TenantScoped()');
    }
    const view = await this.companies.detail(companyId);
    return toCompany(view, await companyLogoUrl(this.files, view.company));
  }
}

import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse } from 'nestjs-zod';
import { TenantScoped } from '../../common/auth/tenant-scoped.decorator';
import { activeCompanyId } from '../../common/context/request-context';
import { ApiProblems } from '../../common/problem/api-problems.decorator';
import { RequirePermission } from '../../iam/access/require-permission.decorator';
import { CompanySettingsDto, UpdateCompanySettingsDto } from './company-settings.schemas';
import { CompanySettingsService } from './company-settings.service';

const TENANT_PROBLEMS =
  'TENANT_REQUIRED, TENANT_FORBIDDEN or COMPANY_ARCHIVED (X-Company-Id), or FORBIDDEN';

/** The active company's settings (ORG-07). */
@ApiTags('company')
@TenantScoped()
@Controller({ path: 'company-settings', version: '1' })
export class CompanySettingsController {
  constructor(private readonly settings: CompanySettingsService) {}

  @Get()
  @RequirePermission('org.company_settings.read')
  @ApiOperation({ summary: "Read the active company's settings" })
  @ZodResponse({ status: 200, type: CompanySettingsDto, description: 'The settings.' })
  @ApiProblems({ 403: `${TENANT_PROBLEMS} (needs org.company_settings.read).` })
  getCompanySettings() {
    return this.settings.get(activeCompanyId());
  }

  @Patch()
  @RequirePermission('org.company_settings.update')
  @ApiOperation({
    summary: "Update the active company's settings",
    description:
      'Work week, timezone and default language. A timezone change affects future ' +
      'computations only and is audited as a company update.',
  })
  @ZodResponse({ status: 200, type: CompanySettingsDto, description: 'The updated settings.' })
  @ApiProblems({
    403: `${TENANT_PROBLEMS} (needs org.company_settings.update).`,
    422: 'WORK_WEEK_EMPTY (field workWeek), or VALIDATION_FAILED.',
  })
  updateCompanySettings(@Body() body: UpdateCompanySettingsDto) {
    return this.settings.update(activeCompanyId(), body);
  }
}

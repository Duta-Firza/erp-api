import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { CompaniesController } from './companies/companies.controller';
import { CompanyController } from './companies/company.controller';
import { CompanySettingsController } from './company-settings/company-settings.controller';
import { DepartmentsController } from './departments/departments.controller';
import {
  BrandingController,
  GroupSettingsController,
} from './group-settings/group-settings.controller';
import { OrgCoreModule } from './org-core.module';
import { JobLevelsController, PositionsController } from './positions/positions.controller';
import { TenantGuard } from './tenant/tenant.guard';
import { TenantAccessAudit } from './tenant/tenant-access-audit';
import { WorkLocationsController } from './work-locations/work-locations.controller';

/**
 * Organization (ORG) for the API: the group profile, branding, company management, and the tenant
 * guard (ORG-03), which `AppModule` registers between authentication and the permission check.
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule],
  controllers: [
    BrandingController,
    GroupSettingsController,
    CompaniesController,
    CompanyController,
    CompanySettingsController,
    WorkLocationsController,
    DepartmentsController,
    JobLevelsController,
    PositionsController,
  ],
  providers: [TenantAccessAudit, TenantGuard],
  exports: [OrgCoreModule, TenantGuard],
})
export class OrgModule {}

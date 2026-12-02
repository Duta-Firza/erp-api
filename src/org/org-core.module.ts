import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { CompaniesService } from './companies/companies.service';
import { CompanySettingsService } from './company-settings/company-settings.service';
import { GroupSettingsService } from './group-settings/group-settings.service';
import { WorkLocationsService } from './work-locations/work-locations.service';

/** Organization services without HTTP: shared by the API (`OrgModule`) and the CLI. */
@Module({
  imports: [IamCoreModule],
  providers: [GroupSettingsService, CompaniesService, CompanySettingsService, WorkLocationsService],
  exports: [GroupSettingsService, CompaniesService, CompanySettingsService, WorkLocationsService],
})
export class OrgCoreModule {}

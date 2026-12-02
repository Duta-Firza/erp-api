import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { CompaniesService } from './companies/companies.service';
import { CompanySettingsService } from './company-settings/company-settings.service';
import { DepartmentsService } from './departments/departments.service';
import { GroupSettingsService } from './group-settings/group-settings.service';
import { JobLevelsService } from './positions/job-levels.service';
import { PositionsService } from './positions/positions.service';
import { EmployeeLookup } from './structure/employee-lookup';
import { OpenableCompanies } from './tenant/openable-companies';
import { WorkLocationsService } from './work-locations/work-locations.service';

/** Organization services without HTTP: shared by the API (`OrgModule`) and the CLI. */
@Module({
  imports: [IamCoreModule],
  providers: [
    GroupSettingsService,
    CompaniesService,
    CompanySettingsService,
    WorkLocationsService,
    EmployeeLookup,
    DepartmentsService,
    JobLevelsService,
    PositionsService,
    OpenableCompanies,
  ],
  exports: [
    GroupSettingsService,
    CompaniesService,
    CompanySettingsService,
    WorkLocationsService,
    EmployeeLookup,
    DepartmentsService,
    JobLevelsService,
    PositionsService,
    OpenableCompanies,
  ],
})
export class OrgCoreModule {}

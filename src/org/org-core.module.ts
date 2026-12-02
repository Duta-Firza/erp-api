import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { CompaniesService } from './companies/companies.service';
import { GroupSettingsService } from './group-settings/group-settings.service';

/** Organization services without HTTP: shared by the API (`OrgModule`) and the CLI. */
@Module({
  imports: [IamCoreModule],
  providers: [GroupSettingsService, CompaniesService],
  exports: [GroupSettingsService, CompaniesService],
})
export class OrgCoreModule {}

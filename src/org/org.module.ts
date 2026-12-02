import { Module } from '@nestjs/common';
import { IamCoreModule } from '../iam/iam-core.module';
import { CompaniesController } from './companies/companies.controller';
import {
  BrandingController,
  GroupSettingsController,
} from './group-settings/group-settings.controller';
import { OrgCoreModule } from './org-core.module';

/** Organization (ORG) for the API: the group profile, branding and company management. */
@Module({
  imports: [IamCoreModule, OrgCoreModule],
  controllers: [BrandingController, GroupSettingsController, CompaniesController],
  exports: [OrgCoreModule],
})
export class OrgModule {}

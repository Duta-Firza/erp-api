import { Module } from '@nestjs/common';
import {
  BrandingController,
  GroupSettingsController,
} from './group-settings/group-settings.controller';
import { OrgCoreModule } from './org-core.module';

/** Organization (ORG) for the API: the group profile and branding; companies follow (ORG-02). */
@Module({
  imports: [OrgCoreModule],
  controllers: [BrandingController, GroupSettingsController],
  exports: [OrgCoreModule],
})
export class OrgModule {}

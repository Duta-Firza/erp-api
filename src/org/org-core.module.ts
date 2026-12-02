import { Module } from '@nestjs/common';
import { GroupSettingsService } from './group-settings/group-settings.service';

/** Organization services without HTTP: shared by the API (`OrgModule`) and the CLI. */
@Module({
  providers: [GroupSettingsService],
  exports: [GroupSettingsService],
})
export class OrgCoreModule {}

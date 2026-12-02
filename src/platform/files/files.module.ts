import { Module } from '@nestjs/common';
import { IamCoreModule } from '../../iam/iam-core.module';
import { OrgCoreModule } from '../../org/org-core.module';
import { FileAccess } from './file-access';
import { FilesController } from './files.controller';
import { UploadIntents } from './upload-intents';
import { UploadsService } from './uploads.service';

/** File uploads and downloads for the API (PLT-02). Storage itself is `StorageModule` (global). */
@Module({
  imports: [IamCoreModule, OrgCoreModule],
  controllers: [FilesController],
  providers: [UploadIntents, FileAccess, UploadsService],
})
export class FilesModule {}

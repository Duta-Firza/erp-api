import { Global, Module } from '@nestjs/common';
import { FilesService } from './files.service';
import { ObjectStorage } from './object-storage';

/**
 * Object storage and the `files` table (PLT-02), for the API, the worker and the CLI. Global, like
 * the audit log: organization services (logos), email (the inline logo) and files use it. The S3
 * client connects on first use only.
 */
@Global()
@Module({
  providers: [ObjectStorage, FilesService],
  exports: [ObjectStorage, FilesService],
})
export class StorageModule {}

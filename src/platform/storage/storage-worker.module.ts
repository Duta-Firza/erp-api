import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../../org/org-core.module';
import { FilesCleanup } from './jobs/files-cleanup';
import { StorageProcessor } from './jobs/storage.processor';
import { STORAGE_QUEUE } from './jobs/storage.queue';
import { StorageJobScheduler } from './jobs/storage-job-scheduler';

/** The storage part of the worker (PLT-02): the `storage` queue and the daily file cleanup. */
@Module({
  imports: [OrgCoreModule, BullModule.registerQueue({ name: STORAGE_QUEUE })],
  providers: [FilesCleanup, StorageProcessor, StorageJobScheduler],
})
export class StorageWorkerModule {}

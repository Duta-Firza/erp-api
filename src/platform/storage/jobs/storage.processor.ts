import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../../common/context/request-context';
import { MonitoredWorkerHost } from '../../../monitoring/monitored-worker-host';
import { FilesCleanup } from './files-cleanup';
import { type CleanupFilesResult, STORAGE_QUEUE, StorageJob } from './storage.queue';

@Processor(STORAGE_QUEUE)
export class StorageProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(StorageProcessor.name);

  constructor(private readonly cleanup: FilesCleanup) {
    super();
  }

  async process(job: Job): Promise<CleanupFilesResult> {
    switch (job.name) {
      case StorageJob.CleanupFiles:
        return runWithContext(systemContext(job.name), () => this.cleanup.run());
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${STORAGE_QUEUE}"`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

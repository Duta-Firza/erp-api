import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { SessionsService } from '../sessions/sessions.service';
import { IAM_QUEUE, IamJob, type PurgeSessionsResult } from './iam.queue';

@Processor(IAM_QUEUE)
export class IamProcessor extends WorkerHost {
  private readonly logger = new Logger(IamProcessor.name);

  constructor(private readonly sessions: SessionsService) {
    super();
  }

  async process(job: Job): Promise<PurgeSessionsResult> {
    switch (job.name) {
      case IamJob.PurgeSessions: {
        const deleted = await runWithContext(systemContext(job.name), () =>
          this.sessions.purgeExpired(),
        );
        this.logger.log(`Purged ${deleted} ended sessions`);
        return { deleted };
      }
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${IAM_QUEUE}"`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { FeedbackPurge, type FeedbackPurgeResult } from '../../platform/feedback/feedback-purge';
import { type PingResult, SYSTEM_QUEUE, SystemJob } from './system.queue';

@Processor(SYSTEM_QUEUE)
export class SystemProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(SystemProcessor.name);

  constructor(private readonly feedbackPurge: FeedbackPurge) {
    super();
  }

  async process(job: Job): Promise<PingResult | FeedbackPurgeResult> {
    switch (job.name) {
      case SystemJob.Ping:
        return { pong: true, processedAt: new Date().toISOString() };
      case SystemJob.FeedbackPurge:
        return runWithContext(systemContext(job.name), () => this.feedbackPurge.run());
      default:
        // Retrying cannot help with a job name nobody handles.
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${SYSTEM_QUEUE}"`);
    }
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log(`Worker for queue "${SYSTEM_QUEUE}" is connected and waiting for jobs`);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`Worker error on queue "${SYSTEM_QUEUE}": ${error.message}`);
  }
}

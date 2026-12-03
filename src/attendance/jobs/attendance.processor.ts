import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import {
  type AnonymizeLocationsData,
  type AnonymizeLocationsResult,
  ATTENDANCE_QUEUE,
  AttendanceJob,
} from './attendance.queue';
import { LocationAnonymizer } from './location-anonymizer';

@Processor(ATTENDANCE_QUEUE)
export class AttendanceProcessor extends WorkerHost {
  private readonly logger = new Logger(AttendanceProcessor.name);

  constructor(private readonly anonymizer: LocationAnonymizer) {
    super();
  }

  async process(job: Job<AnonymizeLocationsData>): Promise<AnonymizeLocationsResult> {
    switch (job.name) {
      case AttendanceJob.AnonymizeLocations:
        return runWithContext(systemContext(job.name), () => this.anonymize(job.data));
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${ATTENDANCE_QUEUE}"`);
    }
  }

  /**
   * One run of `attendance.location.anonymize`: the companies whose local hour is 02 (or the one
   * named in the data), one tenant transaction per batch. Running it twice changes nothing.
   */
  async anonymize(
    data: AnonymizeLocationsData,
    now: Date = new Date(),
  ): Promise<AnonymizeLocationsResult> {
    const companyIds =
      'companyId' in data && typeof data.companyId === 'string'
        ? [data.companyId]
        : await this.anonymizer.dueCompanies(now);
    let anonymized = 0;
    for (const companyId of companyIds) {
      anonymized += await this.anonymizer.anonymizeCompany(companyId, now);
    }
    if (companyIds.length > 0) {
      this.logger.log(`Anonymized ${anonymized} clock events in ${companyIds.length} companies`);
    }
    return { companies: companyIds.length, anonymized };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

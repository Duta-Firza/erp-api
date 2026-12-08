import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { GeocodingService, type SweepResult } from '../geocoding/geocoding.service';
import { ClockOutReminders, type ReminderRunResult } from '../reminders/clock-out-reminders';
import {
  type AnonymizeLocationsData,
  type AnonymizeLocationsResult,
  ATTENDANCE_QUEUE,
  AttendanceJob,
  type ClockOutRemindData,
  type GeocodeSweepData,
} from './attendance.queue';
import { LocationAnonymizer } from './location-anonymizer';

@Processor(ATTENDANCE_QUEUE)
export class AttendanceProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(AttendanceProcessor.name);

  constructor(
    private readonly anonymizer: LocationAnonymizer,
    private readonly geocoding: GeocodingService,
    private readonly reminders: ClockOutReminders,
  ) {
    super();
  }

  async process(
    job: Job<AnonymizeLocationsData | GeocodeSweepData | ClockOutRemindData>,
  ): Promise<
    AnonymizeLocationsResult | { companies: number; swept: SweepResult[] } | ReminderRunResult
  > {
    switch (job.name) {
      case AttendanceJob.AnonymizeLocations:
        return runWithContext(systemContext(job.name), () => this.anonymize(job.data));
      case AttendanceJob.GeocodeSweep:
        return runWithContext(systemContext(job.name), () => this.sweep(job.data));
      case AttendanceJob.ClockOutRemind:
        return runWithContext(systemContext(job.name), () =>
          this.reminders.run(
            new Date(),
            'companyId' in job.data && typeof job.data.companyId === 'string'
              ? job.data.companyId
              : undefined,
          ),
        );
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

  /** One run of the geocoding sweep (ATT-05): the companies whose local hour is 03. */
  async sweep(
    data: GeocodeSweepData,
    now: Date = new Date(),
  ): Promise<{ companies: number; swept: SweepResult[] }> {
    const companyIds =
      'companyId' in data && typeof data.companyId === 'string'
        ? [data.companyId]
        : await this.geocoding.dueCompanies(now);
    const swept: SweepResult[] = [];
    for (const companyId of companyIds) {
      swept.push(await this.geocoding.sweep(companyId, now));
    }
    return { companies: companyIds.length, swept };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

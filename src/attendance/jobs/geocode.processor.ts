import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger, type Type } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { type FillOutcome, GeocodingService } from '../geocoding/geocoding.service';
import { ATTENDANCE_GEOCODE_QUEUE, type GeocodeEventJob, GeocodeJob } from './attendance-jobs';

/**
 * Fills clock event addresses (ATT-05, `attendance.geocode`). A provider error throws, so BullMQ
 * retries with backoff; an event not visible yet retries too.
 */
export class GeocodeProcessorBase extends MonitoredWorkerHost {
  private readonly logger = new Logger('GeocodeProcessor');

  constructor(private readonly geocoding: GeocodingService) {
    super();
  }

  async process(job: Job<GeocodeEventJob>): Promise<{ outcome: FillOutcome }> {
    if (job.name !== GeocodeJob.Fill) {
      throw new UnrecoverableError(
        `Unknown job "${job.name}" on queue "${ATTENDANCE_GEOCODE_QUEUE}"`,
      );
    }
    const outcome = await runWithContext(systemContext(job.name), () =>
      this.geocoding.fillEvent(job.data.companyId, job.data.eventId),
    );
    return { outcome };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

/**
 * The geocoding processor with the provider's rate as a BullMQ limiter (`GEOCODER_RATE_PER_SECOND`
 * calls a second across all workers). The rate comes from the environment, so the class is made
 * when the worker module is built.
 */
export function geocodeProcessorFor(ratePerSecond: number): Type<GeocodeProcessorBase> {
  @Processor(ATTENDANCE_GEOCODE_QUEUE, { limiter: { max: ratePerSecond, duration: 1_000 } })
  class GeocodeProcessor extends GeocodeProcessorBase {}
  return GeocodeProcessor;
}

import { InjectQueue, OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, type Queue, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { CompaniesService } from '../../org/companies/companies.service';
import { AttendanceDaysService, DayNotReadyError } from '../days/attendance-days.service';
import {
  ATTENDANCE_DAYS_QUEUE,
  AttendanceDaysJob,
  type ComputeDayJob,
  type ComputeRangeJob,
  DAY_JOB_OPTIONS,
  type DayTickJob,
} from './attendance-jobs';

type DaysJobData = ComputeDayJob | ComputeRangeJob | DayTickJob;

/**
 * Runs the daily attendance computation (ATT-07): one day after a clock event, ranges after
 * holiday, schedule, employment and start-date changes or a request, and the hourly tick (which
 * fans out into one run per active company). Each job opens its own tenant transactions.
 */
@Processor(ATTENDANCE_DAYS_QUEUE)
export class AttendanceDaysProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(AttendanceDaysProcessor.name);

  constructor(
    private readonly days: AttendanceDaysService,
    private readonly companies: CompaniesService,
    @InjectQueue(ATTENDANCE_DAYS_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async process(job: Job<DaysJobData>): Promise<{ computed: number }> {
    return runWithContext(systemContext(job.name), () => this.run(job.name, job.data));
  }

  async run(
    name: string,
    data: DaysJobData,
    now: Date = new Date(),
  ): Promise<{ computed: number }> {
    switch (name) {
      case AttendanceDaysJob.Compute: {
        const job = data as ComputeDayJob;
        if (
          job.eventId !== undefined &&
          !(await this.days.eventVisible(job.companyId, job.eventId))
        ) {
          // Its request has not committed yet: BullMQ retries.
          throw new DayNotReadyError(job.eventId);
        }
        await this.days.compute(job.companyId, job.employeeId, job.date, { now });
        return { computed: 1 };
      }
      case AttendanceDaysJob.Range: {
        const job = data as ComputeRangeJob;
        const computed = await this.days.computeRange(
          job.companyId,
          job.employeeIds,
          job.from,
          job.to,
          { refreshSchedule: job.refreshSchedule, now },
        );
        this.logger.log(`Recomputed ${computed} days of company ${job.companyId} (${job.reason})`);
        return { computed };
      }
      case AttendanceDaysJob.Tick: {
        const job = data as DayTickJob;
        if (job.companyId !== undefined) {
          return { computed: await this.days.tick(job.companyId, now) };
        }
        const active = await this.companies.all({ activeOnly: true });
        for (const company of active) {
          await this.queue.add(AttendanceDaysJob.Tick, { companyId: company.id }, DAY_JOB_OPTIONS);
        }
        return { computed: 0 };
      }
      default:
        throw new UnrecoverableError(`Unknown job "${name}" on queue "${ATTENDANCE_DAYS_QUEUE}"`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

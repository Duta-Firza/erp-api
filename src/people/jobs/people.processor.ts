import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { CompaniesService } from '../../org/companies/companies.service';
import { EmployeesService } from '../employees/employees.service';
import {
  type CloseEmploymentsData,
  type CloseEmploymentsResult,
  PEOPLE_QUEUE,
  PeopleJob,
} from './people.queue';

@Processor(PEOPLE_QUEUE)
export class PeopleProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(PeopleProcessor.name);

  constructor(
    private readonly companies: CompaniesService,
    private readonly employees: EmployeesService,
  ) {
    super();
  }

  async process(job: Job<CloseEmploymentsData>): Promise<CloseEmploymentsResult> {
    switch (job.name) {
      case PeopleJob.CloseEmployments:
        return runWithContext(systemContext(job.name), () => this.closeEmployments(job.data));
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${PEOPLE_QUEUE}"`);
    }
  }

  /** One tenant transaction per company (multi-tenancy.md, background jobs). */
  async closeEmployments(
    data: CloseEmploymentsData,
    now: Date = new Date(),
  ): Promise<CloseEmploymentsResult> {
    const companyIds =
      'companyId' in data
        ? [data.companyId]
        : (await this.companies.all({ activeOnly: false }))
            .filter((company) => company.defaultTimezone === data.timeZone)
            .map((company) => company.id);
    let closed = 0;
    for (const companyId of companyIds) {
      closed += await this.employees.closeDue(companyId, now);
    }
    this.logger.log(`Closed ${closed} employments in ${companyIds.length} companies`);
    return { companies: companyIds.length, closed };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

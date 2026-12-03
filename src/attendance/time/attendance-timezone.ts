import { Injectable } from '@nestjs/common';
import type { Timezone } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { localDateOf } from './local-time';

/**
 * The attendance timezone (ATT terms): the timezone of the employee's assigned work location
 * (`employees.work_location_id`, even when archived), else the company's default timezone. It
 * dates clock events, holidays and schedules.
 */
@Injectable()
export class AttendanceTimezone {
  constructor(
    private readonly companies: CompaniesService,
    private readonly locations: WorkLocationsService,
  ) {}

  async of(
    companyId: string,
    employee: { readonly workLocationId: string | null },
  ): Promise<Timezone> {
    if (employee.workLocationId !== null) {
      const location = await this.locations.find(companyId, employee.workLocationId);
      if (location !== undefined) {
        return location.timezone;
      }
    }
    return (await this.companies.require(companyId)).defaultTimezone;
  }

  /** The company's default timezone. */
  async ofCompany(companyId: string): Promise<Timezone> {
    return (await this.companies.require(companyId)).defaultTimezone;
  }

  /** Today's date in the company's default timezone. */
  async companyToday(companyId: string, now: Date = new Date()): Promise<string> {
    return localDateOf(await this.ofCompany(companyId), now);
  }
}

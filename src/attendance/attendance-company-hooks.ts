import { Injectable, type OnModuleInit } from '@nestjs/common';
import { CompanyLifecycle } from '../org/companies/company-lifecycle';
import { WorkSchedulesService } from './schedules/work-schedules.service';

/**
 * Registers attendance with the company hooks of the organization core when the module starts:
 * a new company gets its default schedule "Reguler" (ATT-02), and the default schedule follows the
 * company work week (ORG-07). Both run in the company's tenant transaction.
 */
@Injectable()
export class AttendanceCompanyHooks implements OnModuleInit {
  constructor(
    private readonly lifecycle: CompanyLifecycle,
    private readonly schedules: WorkSchedulesService,
  ) {}

  onModuleInit(): void {
    this.lifecycle.register({
      companyCreated: async (companyId, settings) => {
        await this.schedules.createDefault(companyId, settings.workWeek);
      },
      workWeekChanged: (companyId, workWeek) => this.schedules.followWorkWeek(companyId, workWeek),
    });
  }
}

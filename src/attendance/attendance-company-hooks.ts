import { Injectable, type OnModuleInit } from '@nestjs/common';
import { CompanyLifecycle } from '../org/companies/company-lifecycle';
import { EmploymentChanges } from '../people/employment-changes';
import { AttendanceJobs } from './jobs/attendance-jobs';
import { AttendancePolicyService } from './policy/attendance-policy.service';
import { WorkSchedulesService } from './schedules/work-schedules.service';

/**
 * Registers attendance with the company hooks of the organization core when the module starts:
 * a new company gets its default schedule "Reguler" (ATT-02) and its attendance policy (ATT-03,
 * starting on its local creation date for ATT-07), and the default schedule follows the company
 * work week (ORG-07). It also registers with the people module's `EmploymentChanges`, so join and
 * end date edits recompute the affected days (ATT-07). All run in the company's tenant transaction.
 */
@Injectable()
export class AttendanceCompanyHooks implements OnModuleInit {
  constructor(
    private readonly lifecycle: CompanyLifecycle,
    private readonly schedules: WorkSchedulesService,
    private readonly policies: AttendancePolicyService,
    private readonly employments: EmploymentChanges,
    private readonly jobs: AttendanceJobs,
  ) {}

  onModuleInit(): void {
    this.lifecycle.register({
      companyCreated: async (companyId, settings) => {
        await this.schedules.createDefault(companyId, settings.workWeek);
        await this.policies.createDefault(companyId);
      },
      workWeekChanged: (companyId, workWeek) => this.schedules.followWorkWeek(companyId, workWeek),
    });
    // ATT-07: a join or end date edit recomputes the employee's affected days after the commit.
    this.employments.register({
      employmentDatesChanged: (companyId, employeeId, from, to) =>
        this.jobs.computeRange({
          companyId,
          employeeIds: [employeeId],
          from,
          to,
          refreshSchedule: false,
          reason: 'employment',
        }),
    });
  }
}

import { Injectable } from '@nestjs/common';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { daysBetween } from '../time/local-time';
import { MAX_RECOMPUTE_DAYS } from './day.schemas';

/**
 * A recompute request (ATT-07): validated, audited as `attendance_day · recompute`, and queued after
 * the commit. Recomputing keeps the stored schedule snapshots of past days.
 */
@Injectable()
export class AttendanceRecomputeService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeReader,
    private readonly jobs: AttendanceJobs,
  ) {}

  async request(
    companyId: string,
    input: { employeeIds?: readonly string[] | undefined; from: string; to: string },
  ): Promise<{ from: string; to: string; employeeCount: number }> {
    if (input.from > input.to) {
      throw fieldProblem('DATE_RANGE_INVALID', 'from', 'The range ends before it starts.');
    }
    if (daysBetween(input.from, input.to) + 1 > MAX_RECOMPUTE_DAYS) {
      throw fieldProblem(
        'DATE_RANGE_TOO_LONG',
        'to',
        `A recomputation covers at most ${MAX_RECOMPUTE_DAYS} days.`,
      );
    }
    return this.db.withTenant(companyId, async () => {
      let employeeIds: string[] | null = null;
      let employeeCount: number;
      if (input.employeeIds === undefined) {
        employeeCount = (
          await this.employees.employmentsOverlapping(companyId, input.from, input.to)
        ).length;
      } else {
        employeeIds = [...new Set(input.employeeIds)];
        const found = await this.employees.rowsByIds(companyId, employeeIds);
        if (found.length !== employeeIds.length) {
          throw fieldProblem(
            'EMPLOYEE_NOT_FOUND',
            'employeeIds',
            'Some employees are not in this company.',
          );
        }
        employeeCount = employeeIds.length;
      }
      await this.audit.record({
        entityType: 'attendance_day',
        entityId: null,
        action: 'recompute',
        companyId,
        metadata: { from: input.from, to: input.to, employeeCount, employeeIds },
      });
      await this.jobs.computeRange({
        companyId,
        employeeIds,
        from: input.from,
        to: input.to,
        refreshSchedule: false,
        reason: 'request',
      });
      return { from: input.from, to: input.to, employeeCount };
    });
  }
}

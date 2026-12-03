import { Injectable, type OnModuleInit } from '@nestjs/common';
import { and, eq, gte, inArray, lte } from 'drizzle-orm';
import { ApprovalEngineService } from '../../approvals/engine/approval-engine.service';
import { WorkCalendarChanges } from '../../attendance/calendar/work-calendar-changes';
import { WorkingCalendar } from '../../attendance/calendar/working-calendar';
import { uuidv7 } from '../../common/ids/uuidv7';
import { DbContext } from '../../db/db-context';
import { leaveRequestDays, leaveRequests, leaveTypes } from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { EmploymentChanges } from '../../people/employment-changes';
import { AuditService } from '../../platform/audit/audit.service';
import { NotificationService } from '../../platform/notifications/notification.service';
import { LeaveJobs } from '../jobs/leave-jobs';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { round2 } from '../ledger/ledger-rules';
import { LeaveSettingsService } from '../policies/leave-settings.service';
import { leaveYearOf } from '../policies/policy-rules';
import { LeaveApprovalHandlers } from './leave-approval-handlers';
import { countDays } from './leave-counting';
import { LeaveRequestEvaluator } from './leave-request-evaluator';
import { LeaveRequestsService } from './leave-requests.service';

export const RECOUNT_JOB = 'leave.requests.recount';

export interface RecountJob {
  readonly companyId: string;
  readonly employeeIds: readonly string[] | 'all';
  readonly from: string;
  readonly to: string | null;
}

/**
 * Recounts leave after calendar changes and employment ends (LEV-05). Attendance's
 * `WorkCalendarChanges` and people's `EmploymentChanges` queue `leave.requests.recount` after the
 * commit; the job recounts each pending or approved request on those dates in its own transaction:
 * freed days become inactive, new days active (unless another request holds them), approved usage
 * is corrected per leave year, and a request left without days is cancelled.
 */
@Injectable()
export class LeaveRecountService implements OnModuleInit {
  constructor(
    private readonly db: DbContext,
    private readonly jobs: LeaveJobs,
    private readonly calendarChanges: WorkCalendarChanges,
    private readonly employments: EmploymentChanges,
    private readonly calendar: WorkingCalendar,
    private readonly employees: EmployeeReader,
    private readonly settings: LeaveSettingsService,
    private readonly requests: LeaveRequestsService,
    private readonly evaluator: LeaveRequestEvaluator,
    private readonly handlers: LeaveApprovalHandlers,
    private readonly ledger: LeaveLedgerService,
    private readonly engine: ApprovalEngineService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationService,
  ) {}

  onModuleInit(): void {
    this.calendarChanges.register({
      changed: (change) => this.jobs.enqueue(RECOUNT_JOB, change),
    });
    this.employments.register({
      employmentDatesChanged: (companyId, employeeId, from) =>
        this.jobs.enqueue(RECOUNT_JOB, { companyId, employeeIds: [employeeId], from, to: null }),
    });
  }

  /** The job: every pending or approved request touching the dates, one transaction each. */
  async run(job: RecountJob): Promise<{ recounted: number }> {
    const ids = await this.db.withTenant(job.companyId, async (tx) => {
      const rows = await tx
        .select({ id: leaveRequests.id })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.companyId, job.companyId),
            inArray(leaveRequests.status, ['pending', 'approved']),
            gte(leaveRequests.endDate, job.from),
            job.to === null ? undefined : lte(leaveRequests.startDate, job.to),
            job.employeeIds === 'all'
              ? undefined
              : inArray(leaveRequests.employeeId, [...job.employeeIds]),
          ),
        );
      return rows.map((row) => row.id);
    });
    const recountId = uuidv7();
    let recounted = 0;
    for (const id of ids) {
      recounted += (await this.recountOne(job.companyId, id, recountId)) ? 1 : 0;
    }
    return { recounted };
  }

  async recountOne(companyId: string, requestId: string, recountId: string): Promise<boolean> {
    return this.db.withTenant(companyId, async (tx) => {
      const request = await this.requests.requireRow(companyId, requestId);
      if (request.status !== 'pending' && request.status !== 'approved') {
        return false;
      }
      const [employee] = await this.employees.rowsByIds(companyId, [request.employeeId]);
      if (employee === undefined) {
        return false;
      }
      const type = await this.requests.evaluatedType(companyId, request.leaveTypeId);
      const settings = await this.settings.of(companyId);
      const calendarDays = await this.calendar.days(
        companyId,
        employee.id,
        request.startDate,
        request.endDate,
      );
      const counted = countDays({
        counting: type.policy.counting,
        halfDayPart: request.halfDayPart,
        leaveStartDate: settings.leaveStartDate,
        basis: settings.leaveYearBasis,
        joinDate: employee.joinDate,
        calendar: calendarDays,
      }).filter((day) => day.counted);
      const active = await this.handlers.activeDays(companyId, request.id);
      const removed = active.filter((day) => !counted.some((item) => item.date === day.date));
      const others = await this.evaluator.otherActiveDays(companyId, employee.id, request.id);
      const added = counted.filter(
        (day) =>
          !active.some((item) => item.date === day.date) &&
          !others.some((other) => other.date === day.date),
      );
      if (removed.length === 0 && added.length === 0) {
        return false;
      }
      const ended = removed.some(
        (day) => calendarDays.find((item) => item.date === day.date)?.inEmployment === false,
      );
      const before = request.daysCount;
      const after = round2(
        active.filter((day) => !removed.includes(day)).reduce((sum, day) => sum + day.amount, 0) +
          added.reduce((sum, day) => sum + day.amount, 0),
      );
      if (after === 0 && request.status === 'pending' && request.approvalInstanceId !== null) {
        // Instance first, then the employee row (the handler's lock).
        await this.engine.cancel({
          instanceId: request.approvalInstanceId,
          actor: { type: 'system' },
          reason: ended ? 'requester_left' : 'expired',
        });
        await this.notify(companyId, request.id, employee.userId, before, 0);
        return true;
      }
      await this.employees.lockForUpdate(companyId, [employee.id]);
      for (const day of removed) {
        const outside = calendarDays.find((item) => item.date === day.date)?.inEmployment === false;
        await tx
          .update(leaveRequestDays)
          .set({ active: false, freedReason: outside ? 'employment_ended' : 'recount' })
          .where(
            and(
              eq(leaveRequestDays.companyId, companyId),
              eq(leaveRequestDays.leaveRequestId, request.id),
              eq(leaveRequestDays.date, day.date),
              eq(leaveRequestDays.active, true),
            ),
          );
      }
      if (added.length > 0) {
        await tx.insert(leaveRequestDays).values(
          added.map((day) => ({
            companyId,
            leaveRequestId: request.id,
            employeeId: employee.id,
            date: day.date,
            portion: day.portion ?? 'full',
            amount: day.amount,
            periodStart: day.periodStart,
          })),
        );
      }
      let ledgerEntryIds: string[] = [];
      if (request.status === 'approved' && type.policy.tracksBalance) {
        const rows = await this.ledger.rowsOfRequest(companyId, request.id);
        const nowActive = await this.handlers.activeDays(companyId, request.id);
        const periods = new Set([
          ...rows.map((row) => row.periodStart),
          ...nowActive.map((day) => day.periodStart),
        ]);
        const entries = [];
        for (const periodStart of periods) {
          const used = -round2(
            rows
              .filter((row) => row.periodStart === periodStart)
              .reduce((sum, row) => sum + row.days, 0),
          );
          const target = round2(
            nowActive
              .filter((day) => day.periodStart === periodStart)
              .reduce((sum, day) => sum + day.amount, 0),
          );
          const diff = round2(target - used);
          if (diff === 0) {
            continue;
          }
          const first =
            nowActive.find((day) => day.periodStart === periodStart)?.date ??
            rows.find((row) => row.periodStart === periodStart)?.effectiveDate ??
            periodStart;
          entries.push({
            employeeId: employee.id,
            leaveTypeId: request.leaveTypeId,
            period: leaveYearOf(periodStart, settings.leaveYearBasis, employee.joinDate),
            entryType: diff > 0 ? ('usage' as const) : ('reversal' as const),
            days: -diff,
            effectiveDate: first,
            reasonCode: ended ? ('employment_ended' as const) : ('recount' as const),
            leaveRequestId: request.id,
            key: `recount:${recountId}:${request.id}:${periodStart}`,
          });
        }
        ledgerEntryIds = (await this.ledger.append(companyId, entries)).map((row) => row.id);
      }
      await this.handlers.setStatus(companyId, request.id, {
        daysCount: after,
        ...(after === 0
          ? {
              status: 'cancelled',
              cancelledAt: new Date(),
              cancelKind: ended ? 'employment_ended' : 'no_days_left',
            }
          : {}),
      });
      await this.audit.record({
        entityType: 'leave_request',
        entityId: request.id,
        action: ended ? 'free_days' : 'recount',
        asSystem: true,
        changes: { daysCount: { from: before, to: after } },
        metadata: {
          removed: removed.map((day) => day.date),
          added: added.map((day) => day.date),
          skipped: counted
            .filter(
              (day) =>
                !active.some((item) => item.date === day.date) &&
                others.some((other) => other.date === day.date),
            )
            .map((day) => day.date),
          ledgerEntryIds,
        },
      });
      if (request.status === 'approved') {
        await this.requests.recomputeAttendance(companyId, request);
      }
      await this.notify(companyId, request.id, employee.userId, before, after);
      return true;
    });
  }

  private async notify(
    companyId: string,
    requestId: string,
    userId: string,
    before: number,
    after: number,
  ) {
    const request = await this.requests.requireRow(companyId, requestId);
    const [type] = await this.db
      .requireTransaction()
      .select({ name: leaveTypes.name })
      .from(leaveTypes)
      .where(and(eq(leaveTypes.companyId, companyId), eq(leaveTypes.id, request.leaveTypeId)));
    await this.notifications.notify({
      userId,
      companyId,
      type: 'leave.request.recounted',
      payload: {
        requestId,
        startDate: request.startDate,
        endDate: request.endDate,
        leaveTypeName: type?.name ?? '',
        before,
        after,
      },
    });
  }
}

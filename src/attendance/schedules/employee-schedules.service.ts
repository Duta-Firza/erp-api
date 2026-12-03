import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
} from 'drizzle-orm';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type EmployeeScheduleRow,
  employeeSchedules,
  employees,
  users,
  workSchedules,
} from '../../db/schema';
import type { EmployeeRef } from '../../org/structure/employee-lookup';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges } from '../../platform/audit/audit-changes';
import { WorkCalendarChanges } from '../calendar/work-calendar-changes';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { addDays } from '../time/local-time';
import { assignmentProblem, planReplacement } from './schedule-rules';
import { WorkSchedulesService } from './work-schedules.service';

export type AssignmentFailureCode =
  | 'EMPLOYEE_NOT_FOUND'
  | 'SCHEDULE_BEFORE_JOIN'
  | 'EMPLOYMENT_ENDED';
export type AssignmentStatus = 'current' | 'upcoming' | 'ended';

export interface ScheduleRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: 'fixed' | 'flexible';
  readonly archived: boolean;
}

/** An assignment with its employee and schedule, as the API shows it. */
export interface EmployeeScheduleView {
  readonly row: EmployeeScheduleRow;
  readonly employee: EmployeeRef;
  readonly schedule: ScheduleRef;
}

export interface AssignmentResult {
  readonly assigned: string[];
  readonly failed: { employeeId: string; code: AssignmentFailureCode }[];
}

/**
 * Schedule assignments (ATT-02), a tenant table. A new assignment replaces everything from its date
 * on: the assignment covering the date ends the day before, later ones are deleted (they never
 * applied) and audited as `cancel`; the new one is open-ended. Each employee's assignments are
 * serialized on the employee row lock (`EmployeeReader.lockForUpdate`). Every method joins the
 * request's tenant transaction.
 */
@Injectable()
export class EmployeeSchedulesService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeReader,
    private readonly schedules: WorkSchedulesService,
    private readonly timezone: AttendanceTimezone,
    private readonly jobs: AttendanceJobs,
    private readonly calendarChanges: WorkCalendarChanges,
  ) {}

  /**
   * Assigns a schedule to many employees from a date (bulk, "Tetapkan ke pegawai"). Employees of
   * another company or unknown (`EMPLOYEE_NOT_FOUND`), with a later join date
   * (`SCHEDULE_BEFORE_JOIN`) or an employment that ends before the date (`EMPLOYMENT_ENDED`) are
   * skipped; the others are assigned. Archived schedules answer `422 SCHEDULE_ARCHIVED`.
   */
  async assign(
    companyId: string,
    scheduleId: string,
    employeeIds: readonly string[],
    effectiveFrom: string,
  ): Promise<AssignmentResult> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.schedules.requireAssignable(companyId, scheduleId);
      const ids = [...new Set(employeeIds)];
      const found = new Map(
        (await this.employees.lockForUpdate(companyId, ids)).map((row) => [row.id, row]),
      );
      const bulkRequestId = currentRequestContext()?.requestId ?? null;
      const actor = currentUserId();
      const result: AssignmentResult = { assigned: [], failed: [] };
      for (const employeeId of ids) {
        const employee = found.get(employeeId);
        if (employee === undefined) {
          result.failed.push({ employeeId, code: 'EMPLOYEE_NOT_FOUND' });
          continue;
        }
        const problem = assignmentProblem(employee, effectiveFrom);
        if (problem !== null) {
          result.failed.push({ employeeId, code: problem });
          continue;
        }
        const existing = await tx
          .select()
          .from(employeeSchedules)
          .where(
            and(
              eq(employeeSchedules.companyId, companyId),
              eq(employeeSchedules.employeeId, employeeId),
            ),
          )
          .orderBy(asc(employeeSchedules.effectiveFrom));
        const plan = planReplacement(existing, effectiveFrom);
        const metadata = { bulkRequestId, replacedBy: scheduleId, effectiveFrom };
        for (const id of plan.cancel) {
          const [cancelled] = await tx
            .delete(employeeSchedules)
            .where(and(eq(employeeSchedules.companyId, companyId), eq(employeeSchedules.id, id)))
            .returning();
          if (cancelled !== undefined) {
            await this.audit.record({
              entityType: 'employee_schedule',
              entityId: id,
              action: 'cancel',
              companyId,
              changes: createdValues(auditedFields(cancelled)),
              metadata,
            });
          }
        }
        for (const end of plan.end) {
          const before = existing.find((row) => row.id === end.id);
          await tx
            .update(employeeSchedules)
            .set({ effectiveTo: end.effectiveTo, updatedAt: new Date(), updatedBy: actor })
            .where(
              and(eq(employeeSchedules.companyId, companyId), eq(employeeSchedules.id, end.id)),
            );
          await this.audit.record({
            entityType: 'employee_schedule',
            entityId: end.id,
            action: 'end',
            companyId,
            changes: diffChanges(
              { effectiveTo: before?.effectiveTo ?? null },
              { effectiveTo: end.effectiveTo },
            ),
            metadata,
          });
        }
        const [created] = await tx
          .insert(employeeSchedules)
          .values({
            companyId,
            employeeId,
            scheduleId,
            effectiveFrom,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning();
        if (created === undefined) {
          throw new Error('insert into employee_schedules returned nothing');
        }
        await this.audit.record({
          entityType: 'employee_schedule',
          entityId: created.id,
          action: 'assign',
          companyId,
          changes: createdValues(auditedFields(created)),
          metadata: { bulkRequestId, employeeCount: ids.length },
        });
        result.assigned.push(employeeId);
      }
      if (result.assigned.length > 0) {
        // ATT-07: a past start resolves the schedule again from that day to today.
        await this.jobs.computeRange({
          companyId,
          employeeIds: result.assigned,
          from: effectiveFrom,
          to: null,
          refreshSchedule: true,
          reason: 'assignment',
        });
        await this.calendarChanges.changed({
          companyId,
          employeeIds: result.assigned,
          from: effectiveFrom,
          to: null,
        });
      }
      return result;
    });
  }

  /**
   * Ends an assignment on `effectiveTo` (its last day). It must be on or after the start and before
   * the employee's next assignment (`422 SCHEDULE_END_INVALID`).
   */
  async end(companyId: string, id: string, effectiveTo: string): Promise<EmployeeScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      const [current] = await tx
        .select()
        .from(employeeSchedules)
        .where(and(eq(employeeSchedules.companyId, companyId), eq(employeeSchedules.id, id)));
      if (current === undefined) {
        throw notFound();
      }
      await this.employees.lockForUpdate(companyId, [current.employeeId]);
      const [before] = await tx
        .select()
        .from(employeeSchedules)
        .where(and(eq(employeeSchedules.companyId, companyId), eq(employeeSchedules.id, id)))
        .for('update');
      if (before === undefined) {
        throw notFound();
      }
      if (effectiveTo < before.effectiveFrom) {
        throw endInvalid('The assignment cannot end before it starts.');
      }
      const [next] = await tx
        .select({ id: employeeSchedules.id })
        .from(employeeSchedules)
        .where(
          and(
            eq(employeeSchedules.companyId, companyId),
            eq(employeeSchedules.employeeId, before.employeeId),
            ne(employeeSchedules.id, id),
            gt(employeeSchedules.effectiveFrom, before.effectiveFrom),
            lte(employeeSchedules.effectiveFrom, effectiveTo),
          ),
        );
      if (next !== undefined) {
        throw endInvalid('The assignment would overlap the next one.');
      }
      if (before.effectiveTo !== effectiveTo) {
        await tx
          .update(employeeSchedules)
          .set({ effectiveTo, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(employeeSchedules.companyId, companyId), eq(employeeSchedules.id, id)));
        await this.audit.record({
          entityType: 'employee_schedule',
          entityId: id,
          action: 'end',
          companyId,
          changes: diffChanges({ effectiveTo: before.effectiveTo }, { effectiveTo }),
        });
        // ATT-07: the days between the old and the new end switch schedule.
        const earlier =
          before.effectiveTo === null || effectiveTo < before.effectiveTo
            ? effectiveTo
            : before.effectiveTo;
        await this.jobs.computeRange({
          companyId,
          employeeIds: [before.employeeId],
          from: addDays(earlier, 1),
          to:
            before.effectiveTo === null
              ? null
              : before.effectiveTo > effectiveTo
                ? before.effectiveTo
                : effectiveTo,
          refreshSchedule: true,
          reason: 'assignment',
        });
        await this.calendarChanges.changed({
          companyId,
          employeeIds: [before.employeeId],
          from: addDays(earlier, 1),
          to:
            before.effectiveTo === null
              ? null
              : before.effectiveTo > effectiveTo
                ? before.effectiveTo
                : effectiveTo,
        });
      }
      const [view] = await this.views(tx, companyId, [{ ...before, effectiveTo }]);
      if (view === undefined) {
        throw notFound();
      }
      return view;
    });
  }

  /**
   * One page of a schedule's assignments, by employee name. `current`: in force today (the company
   * date); `upcoming`: starting later; `ended`: ended before today.
   */
  async listForSchedule(
    companyId: string,
    scheduleId: string,
    query: { status?: AssignmentStatus | undefined; limit: number; cursor?: string | undefined },
  ): Promise<{ data: EmployeeScheduleView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    await this.schedules.get(companyId, scheduleId);
    const today = await this.timezone.companyToday(companyId);
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({ row: employeeSchedules, fullName: users.fullName })
        .from(employeeSchedules)
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, employeeSchedules.companyId),
            eq(employees.id, employeeSchedules.employeeId),
          ),
        )
        .innerJoin(users, eq(users.id, employees.userId))
        .where(
          and(
            eq(employeeSchedules.companyId, companyId),
            eq(employeeSchedules.scheduleId, scheduleId),
            statusFilter(query.status, today),
            after === undefined
              ? undefined
              : or(
                  gt(users.fullName, after[0] ?? ''),
                  and(eq(users.fullName, after[0] ?? ''), gt(employeeSchedules.id, after[1] ?? '')),
                ),
          ),
        )
        .orderBy(asc(users.fullName), asc(employeeSchedules.id))
        .limit(query.limit + 1);
      const page = toPage(rows, query.limit, (item) => [item.fullName, item.row.id]);
      return {
        data: await this.views(
          tx,
          companyId,
          page.data.map((item) => item.row),
        ),
        nextCursor: page.nextCursor,
      };
    });
  }

  /** An employee's assignments, newest first, or `404` for an employee outside the company. */
  async history(companyId: string, employeeId: string): Promise<EmployeeScheduleView[]> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireEmployee(companyId, employeeId);
      const rows = await tx
        .select()
        .from(employeeSchedules)
        .where(
          and(
            eq(employeeSchedules.companyId, companyId),
            eq(employeeSchedules.employeeId, employeeId),
          ),
        )
        .orderBy(desc(employeeSchedules.effectiveFrom), desc(employeeSchedules.id));
      return this.views(tx, companyId, rows);
    });
  }

  /** The employee of the company (any status), or `404 NOT_FOUND`. */
  async requireEmployee(companyId: string, employeeId: string) {
    const [employee] = await this.employees.rowsByIds(companyId, [employeeId]);
    if (employee === undefined) {
      throw notFoundProblem('The employee does not exist.');
    }
    return employee;
  }

  private async views(
    tx: Transaction,
    companyId: string,
    rows: readonly EmployeeScheduleRow[],
  ): Promise<EmployeeScheduleView[]> {
    if (rows.length === 0) {
      return [];
    }
    const refs = await this.employees.refs(
      companyId,
      rows.map((row) => row.employeeId),
    );
    const schedules = await tx
      .select({
        id: workSchedules.id,
        code: workSchedules.code,
        name: workSchedules.name,
        type: workSchedules.type,
        archivedAt: workSchedules.archivedAt,
      })
      .from(workSchedules)
      .where(
        and(
          eq(workSchedules.companyId, companyId),
          inArray(workSchedules.id, [...new Set(rows.map((row) => row.scheduleId))]),
        ),
      );
    const byId = new Map(schedules.map((row) => [row.id, row]));
    const views: EmployeeScheduleView[] = [];
    for (const row of rows) {
      const employee = refs.get(row.employeeId);
      const schedule = byId.get(row.scheduleId);
      if (employee === undefined || schedule === undefined) {
        continue;
      }
      views.push({
        row,
        employee,
        schedule: {
          id: schedule.id,
          code: schedule.code,
          name: schedule.name,
          type: schedule.type,
          archived: schedule.archivedAt !== null,
        },
      });
    }
    return views;
  }
}

function statusFilter(status: AssignmentStatus | undefined, today: string) {
  switch (status) {
    case 'current':
      return and(
        lte(employeeSchedules.effectiveFrom, today),
        or(isNull(employeeSchedules.effectiveTo), gte(employeeSchedules.effectiveTo, today)),
      );
    case 'upcoming':
      return gt(employeeSchedules.effectiveFrom, today);
    case 'ended':
      return and(
        isNotNull(employeeSchedules.effectiveTo),
        lt(employeeSchedules.effectiveTo, today),
      );
    default:
      return undefined;
  }
}

function auditedFields(row: EmployeeScheduleRow) {
  return {
    employeeId: row.employeeId,
    scheduleId: row.scheduleId,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
  };
}

function endInvalid(message: string) {
  return fieldProblem('SCHEDULE_END_INVALID', 'effectiveTo', message);
}

function notFound() {
  return notFoundProblem('The schedule assignment does not exist.');
}

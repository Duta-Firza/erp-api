import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import {
  type AttendanceEventRow,
  attendanceDays,
  attendanceEvents,
  attendanceEventsActive,
  type EmployeeRow,
} from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendanceDaysService } from '../days/attendance-days.service';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import { hrClockOutAt, hrClockOutValid } from '../reminders/clock-out-rules';
import { DAILY_EVENT_LIMIT, requestHash } from './clock-rules';

export interface HrClockOutInput {
  /** The local time on the attendance day, `HH:mm` (the next date when before the clock-in). */
  readonly time: string;
  readonly reason: string;
}

/**
 * A missing clock-out recorded by HR (ATT-11): on an `incomplete` day, a new `out` event with
 * `source = hr`, the `manual` flag, the reason as its note, no location and the HR user as
 * `created_by`, then the day is recomputed. Clock events stay append-only: this never edits one.
 * The employee row is locked, as for the employee's own clock events. Voided events (ATT-12) are
 * ignored.
 */
@Injectable()
export class HrClockOutService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly employees: EmployeeReader,
    private readonly policies: AttendancePolicyService,
    private readonly days: AttendanceDaysService,
  ) {}

  async record(
    companyId: string,
    employeeId: string,
    date: string,
    input: HrClockOutInput,
    now: Date = new Date(),
  ): Promise<{ event: AttendanceEventRow; employee: EmployeeRow }> {
    return this.db.withTenant(companyId, async (tx) => {
      const [employee] = await this.employees.lockForUpdate(companyId, [employeeId]);
      if (employee === undefined) {
        throw notFoundProblem('No such employee in this company.');
      }
      const [day] = await tx
        .select({ status: attendanceDays.status })
        .from(attendanceDays)
        .where(
          and(
            eq(attendanceDays.companyId, companyId),
            eq(attendanceDays.employeeId, employeeId),
            eq(attendanceDays.localDate, date),
          ),
        );
      const [open] = await tx
        .select()
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employeeId),
            eq(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(desc(attendanceEventsActive.occurredAt), desc(attendanceEventsActive.id))
        .limit(1);
      if (day?.status !== 'incomplete' || open === undefined || open.kind !== 'in') {
        throw conflictProblem(
          'DAY_NOT_INCOMPLETE',
          'Only an incomplete day (a clock-in that was never closed) can get a clock-out from HR.',
        );
      }
      const policy = await this.policies.policyOf(companyId);
      const at = hrClockOutAt(date, input.time, open.timezone, open.occurredAt);
      const [next] = await tx
        .select({ occurredAt: attendanceEventsActive.occurredAt })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employeeId),
            gt(attendanceEventsActive.occurredAt, open.occurredAt),
          ),
        )
        .orderBy(asc(attendanceEventsActive.occurredAt))
        .limit(1);
      if (
        !hrClockOutValid(at, open.occurredAt, policy.maxShiftHours, now) ||
        (next !== undefined && at.getTime() >= next.occurredAt.getTime())
      ) {
        throw fieldProblem(
          'CLOCK_OUT_TIME_INVALID',
          'time',
          `The time must be after the clock-in, within ${policy.maxShiftHours} hours of it, ` +
            'before the next clock event and not in the future.',
        );
      }
      const [counted] = await tx
        .select({ value: count() })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employeeId),
            eq(attendanceEventsActive.localDate, date),
          ),
        );
      if ((counted?.value ?? 0) >= DAILY_EVENT_LIMIT) {
        throw conflictProblem(
          'DAILY_EVENT_LIMIT',
          `At most ${DAILY_EVENT_LIMIT} clock events per day.`,
        );
      }
      const [row] = await tx
        .insert(attendanceEvents)
        .values({
          companyId,
          employeeId,
          kind: 'out',
          occurredAt: at,
          deviceTime: null,
          localDate: date,
          timezone: open.timezone,
          flags: ['manual'],
          source: 'hr',
          note: input.reason,
          device: null,
          idempotencyKey: `hr:${randomUUID()}`,
          requestHash: requestHash({ employeeId, date, time: input.time, reason: input.reason }),
          createdBy: currentUserId(),
        })
        .returning();
      if (row === undefined) {
        throw new Error('insert into attendance_events returned nothing');
      }
      await this.audit.record({
        entityType: 'attendance_event',
        entityId: row.id,
        action: 'create',
        companyId,
        metadata: {
          kind: row.kind,
          source: row.source,
          flags: row.flags,
          employeeId,
          date,
          time: input.time,
          reason: input.reason,
        },
      });
      await this.days.compute(companyId, employeeId, date, { now });
      return { event: row, employee };
    });
  }
}

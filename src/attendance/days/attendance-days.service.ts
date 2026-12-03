import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type AttendanceDayRow,
  attendanceDays,
  attendanceEvents,
  attendanceEventsActive,
  attendanceEventVoids,
  type EmployeeRow,
  type Timezone,
} from '../../db/schema';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { HolidayCalendar } from '../holidays/holiday-calendar';
import { LeaveDays, leaveOfDay } from '../leave/leave-days';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import type { AttendancePolicy } from '../policy/policy-rules';
import { ScheduleResolver } from '../schedules/schedule-resolver';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { addDays, datesBetween, earlierDate, localDateOf } from '../time/local-time';
import { type ComputedDay, computeDay, type DayEvent, snapshotOf } from './day-rules';

/** Arbitrary constant: with the employee and date, the advisory lock of one day's computation. */
const DAY_LOCK_CLASS = 61_204_077;

/** Employees per batch of the hourly run (ATT-07). */
export const TICK_BATCH_SIZE = 500;

/** A clock event the day job waits for is not visible yet: BullMQ retries the job. */
export class DayNotReadyError extends Error {
  constructor(eventId: string) {
    super(`Clock event ${eventId} is not visible yet`);
    this.name = 'DayNotReadyError';
  }
}

export interface ComputeOptions {
  /** Resolve the schedule again instead of keeping the stored snapshot (assignment changes). */
  readonly refreshSchedule?: boolean;
  readonly now?: Date;
}

/**
 * The daily attendance computation (ATT-07). One `attendance_days` row per employee and attendance
 * day, derived from the day's clock events (by their stored `local_date`), the schedule in force
 * (a past day keeps the snapshot it was first computed with), the observed holiday and the policy.
 * Each day is computed in its own tenant transaction under an advisory lock, and stored with an
 * upsert, so a recomputation with the same inputs gives the same row. Rows are derived data and are
 * not audited.
 */
@Injectable()
export class AttendanceDaysService {
  private readonly logger = new Logger(AttendanceDaysService.name);

  constructor(
    private readonly db: DbContext,
    private readonly employees: EmployeeReader,
    private readonly timezone: AttendanceTimezone,
    private readonly policies: AttendancePolicyService,
    private readonly resolver: ScheduleResolver,
    private readonly calendar: HolidayCalendar,
    private readonly leaveDays: LeaveDays,
  ) {}

  /** Whether a clock event is visible (the day job waits for its trigger). */
  async eventVisible(companyId: string, eventId: string): Promise<boolean> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select({ id: attendanceEvents.id })
        .from(attendanceEvents)
        .where(and(eq(attendanceEvents.companyId, companyId), eq(attendanceEvents.id, eventId)));
      return row !== undefined;
    });
  }

  /**
   * Computes one employee's day and stores it, or deletes its row when the day gets none (outside
   * the employment, or before the start date without events). Returns the stored row. Voided clock
   * events (ATT-12) are left out.
   */
  async compute(
    companyId: string,
    employeeId: string,
    date: string,
    options: ComputeOptions & { policy?: AttendancePolicy; employee?: EmployeeRow } = {},
  ): Promise<AttendanceDayRow | null> {
    const now = options.now ?? new Date();
    return this.db.withTenant(companyId, async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${DAY_LOCK_CLASS}, hashtext(${`${employeeId}:${date}`}))`,
      );
      const employee =
        options.employee ?? (await this.employees.rowsByIds(companyId, [employeeId]))[0];
      if (employee === undefined) {
        return null;
      }
      const events = await tx
        .select({
          kind: attendanceEventsActive.kind,
          occurredAt: attendanceEventsActive.occurredAt,
          flags: attendanceEventsActive.flags,
          timezone: attendanceEventsActive.timezone,
        })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employeeId),
            eq(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(asc(attendanceEventsActive.occurredAt), asc(attendanceEventsActive.id));
      const [existing] = await this.storedRow(tx, companyId, employeeId, date);
      const timezone = events[0]?.timezone ?? (await this.timezone.of(companyId, employee));
      const computed = await this.computeWith(tx, companyId, employee, date, events, {
        ...options,
        now,
        timezone,
        existing,
      });
      if (computed === null) {
        if (existing !== undefined) {
          await tx.delete(attendanceDays).where(eq(attendanceDays.id, existing.id));
        }
        return null;
      }
      const values = { ...computed, timezone, computedAt: now };
      const [row] = await tx
        .insert(attendanceDays)
        .values({ companyId, employeeId, localDate: date, ...values })
        .onConflictDoUpdate({
          target: [attendanceDays.companyId, attendanceDays.employeeId, attendanceDays.localDate],
          set: values,
        })
        .returning();
      return row ?? null;
    });
  }

  /**
   * The day an employee would get with these events (ATT-12 previews a correction with it), by the
   * rules and inputs of `compute`, without storing anything. `null` when the day gets no row.
   */
  async simulate(
    companyId: string,
    employee: EmployeeRow,
    date: string,
    events: readonly DayEvent[],
    options: { now: Date; timezone: Timezone; corrected: boolean },
  ): Promise<ComputedDay | null> {
    return this.db.withTenant(companyId, async (tx) => {
      const [existing] = await this.storedRow(tx, companyId, employee.id, date);
      return this.computeWith(tx, companyId, employee, date, events, {
        now: options.now,
        timezone: options.timezone,
        existing,
        corrected: options.corrected,
      });
    });
  }

  /** The attendance timezone of a day: its stored row's, else the employee's current one. */
  async dayTimezone(
    companyId: string,
    employee: EmployeeRow,
    existing?: AttendanceDayRow,
  ): Promise<Timezone> {
    return existing?.timezone ?? (await this.timezone.of(companyId, employee));
  }

  /** An employee's stored day, if any. */
  async storedDay(
    companyId: string,
    employeeId: string,
    date: string,
  ): Promise<AttendanceDayRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await this.storedRow(tx, companyId, employeeId, date);
      return row;
    });
  }

  private storedRow(tx: Transaction, companyId: string, employeeId: string, date: string) {
    return tx
      .select()
      .from(attendanceDays)
      .where(
        and(
          eq(attendanceDays.companyId, companyId),
          eq(attendanceDays.employeeId, employeeId),
          eq(attendanceDays.localDate, date),
        ),
      );
  }

  private async computeWith(
    tx: Transaction,
    companyId: string,
    employee: EmployeeRow,
    date: string,
    events: readonly DayEvent[],
    options: ComputeOptions & {
      now: Date;
      timezone: Timezone;
      existing: AttendanceDayRow | undefined;
      policy?: AttendancePolicy;
      corrected?: boolean;
    },
  ): Promise<ComputedDay | null> {
    const { now, timezone, existing } = options;
    const policy = options.policy ?? (await this.policies.policyOf(companyId));
    const today = localDateOf(timezone, now);
    // A past day keeps the schedule it was first computed with (ATT-02: editing a schedule never
    // rewrites history); assignment changes resolve it again.
    let schedule: {
      id: string | null;
      snapshot: NonNullable<AttendanceDayRow['scheduleSnapshot']>;
    } | null;
    if (existing?.scheduleSnapshot != null && options.refreshSchedule !== true && date < today) {
      schedule = { id: existing.scheduleId, snapshot: existing.scheduleSnapshot };
    } else {
      const resolved = await this.resolver.scheduleFor(companyId, employee.id, date);
      schedule =
        resolved === null
          ? null
          : { id: resolved.schedule.id, snapshot: snapshotOf(resolved, date) };
    }
    const holiday = await this.calendar.isObservedHoliday(companyId, date);
    const leave = leaveOfDay(
      await this.leaveDays.approvedDays({
        companyId,
        employeeIds: [employee.id],
        from: date,
        to: date,
      }),
    );
    const corrected =
      options.corrected ??
      (await tx
        .select({ id: attendanceEventVoids.id })
        .from(attendanceEventVoids)
        .innerJoin(
          attendanceEvents,
          and(
            eq(attendanceEvents.companyId, attendanceEventVoids.companyId),
            eq(attendanceEvents.id, attendanceEventVoids.eventId),
          ),
        )
        .where(
          and(
            eq(attendanceEventVoids.companyId, companyId),
            eq(attendanceEventVoids.employeeId, employee.id),
            eq(attendanceEvents.localDate, date),
          ),
        )
        .limit(1)
        .then((rows) => rows.length > 0));
    return computeDay({
      date,
      timezone,
      now,
      employment: { joinDate: employee.joinDate, endDate: employee.endDate },
      attendanceStartDate: policy.attendanceStartDate,
      maxShiftHours: policy.maxShiftHours,
      schedule,
      holidayId: holiday?.id ?? null,
      events,
      leave: leave === null ? null : { requestId: leave.requestId, portion: leave.portion },
      corrected,
    });
  }

  /**
   * Recomputes employees (all whose employment overlaps the range when `employeeIds` is null) over
   * a range, never past each employee's today. Before the start date only dates with events or
   * existing rows are visited. Returns how many days were computed.
   */
  async computeRange(
    companyId: string,
    employeeIds: readonly string[] | null,
    from: string,
    to: string | null,
    options: ComputeOptions = {},
  ): Promise<number> {
    const now = options.now ?? new Date();
    const policy = await this.policies.policyOf(companyId);
    const tzOf = await this.timezone.resolver(companyId);
    const end = to ?? addDays(localDateOf('Asia/Jayapura', now), 1);
    const employees =
      employeeIds === null
        ? await this.employees.employmentsOverlapping(companyId, from, end)
        : await this.employees.rowsByIds(companyId, employeeIds);
    let computed = 0;
    for (const employee of employees) {
      const today = localDateOf(tzOf(employee), now);
      const last = earlierDate(end, today);
      for (const date of await this.datesToVisit(companyId, employee.id, from, last, policy)) {
        await this.compute(companyId, employee.id, date, { ...options, now, policy, employee });
        computed += 1;
      }
    }
    return computed;
  }

  /**
   * The hourly run for one company (ATT-07): today's row for every active employee (in batches),
   * then every `pending` or `open` row of an earlier day, so closed days become `absent` and stale
   * clock-ins `incomplete`. Returns how many days were computed.
   */
  async tick(companyId: string, now: Date = new Date()): Promise<number> {
    const policy = await this.policies.policyOf(companyId);
    const tzOf = await this.timezone.resolver(companyId);
    const anyToday = localDateOf('Asia/Jakarta', now);
    const employees = (
      await this.employees.employmentsOverlapping(
        companyId,
        addDays(anyToday, -1),
        addDays(anyToday, 1),
      )
    ).filter((employee) => employee.status === 'active');
    let computed = 0;
    const done = new Set<string>();
    for (let index = 0; index < employees.length; index += TICK_BATCH_SIZE) {
      for (const employee of employees.slice(index, index + TICK_BATCH_SIZE)) {
        const today = localDateOf(tzOf(employee), now);
        await this.compute(companyId, employee.id, today, { now, policy, employee });
        done.add(`${employee.id}:${today}`);
        computed += 1;
      }
    }
    const stale = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ employeeId: attendanceDays.employeeId, localDate: attendanceDays.localDate })
        .from(attendanceDays)
        .where(
          and(
            eq(attendanceDays.companyId, companyId),
            inArray(attendanceDays.status, ['pending', 'open']),
            lte(attendanceDays.localDate, addDays(anyToday, 1)),
          ),
        ),
    );
    for (const row of stale) {
      if (!done.has(`${row.employeeId}:${row.localDate}`)) {
        await this.compute(companyId, row.employeeId, row.localDate, { now, policy });
        computed += 1;
      }
    }
    this.logger.debug(`Computed ${computed} attendance days of company ${companyId}`);
    return computed;
  }

  /** Dates of a range to compute: every date from the start date on, earlier ones only with data. */
  private async datesToVisit(
    companyId: string,
    employeeId: string,
    from: string,
    to: string,
    policy: AttendancePolicy,
  ): Promise<string[]> {
    if (from > to) {
      return [];
    }
    const start = policy.attendanceStartDate;
    const dates = new Set<string>(datesBetween(from > start ? from : start, to));
    if (from < start) {
      const beforeEnd = addDays(start, -1) < to ? addDays(start, -1) : to;
      const known = await this.db.withTenant(companyId, async (tx) => {
        const withEvents = await tx
          .selectDistinct({ date: attendanceEvents.localDate })
          .from(attendanceEvents)
          .where(
            and(
              eq(attendanceEvents.companyId, companyId),
              eq(attendanceEvents.employeeId, employeeId),
              gte(attendanceEvents.localDate, from),
              lte(attendanceEvents.localDate, beforeEnd),
            ),
          );
        const withRows = await tx
          .select({ date: attendanceDays.localDate })
          .from(attendanceDays)
          .where(
            and(
              eq(attendanceDays.companyId, companyId),
              eq(attendanceDays.employeeId, employeeId),
              gte(attendanceDays.localDate, from),
              lt(attendanceDays.localDate, start),
            ),
          );
        return [...withEvents, ...withRows].map((row) => row.date);
      });
      for (const date of known) {
        dates.add(date);
      }
    }
    return [...dates].sort();
  }
}

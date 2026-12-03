import { Injectable } from '@nestjs/common';
import { and, asc, count, desc, eq, gt, gte, inArray, lt, lte, ne } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import {
  attendanceCorrections,
  attendanceEventsActive,
  type CorrectionDaySummary,
  type EmployeeRow,
  type StoredCorrectionChange,
  type Timezone,
} from '../../db/schema';
import { AttendanceDaysService } from '../days/attendance-days.service';
import type { ComputedDay, DayEvent } from '../days/day-rules';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import { AttendanceTimezone } from '../time/attendance-timezone';
import { localDateOf } from '../time/local-time';
import {
  type AfterEvent,
  type BeforeEvent,
  type CorrectionRuleError,
  type CorrectionWindow,
  correctionWindow,
  inWindow,
  monthlyLimitReached,
  monthOf,
  type ResultingDay,
  resultingDay,
} from './correction-rules';

/**
 * Which rules apply: `self` (an employee's request: the window, a pending correction, the monthly
 * limit and the resulting day), `hr` (HR applies it: the employment up to today and the resulting
 * day), `apply` (an approval: the resulting day against the current active events only).
 */
export type EvaluationMode = 'self' | 'hr' | 'apply';

export interface CorrectionEvaluation {
  readonly timezone: Timezone;
  readonly window: CorrectionWindow;
  readonly result: ResultingDay;
  readonly before: CorrectionDaySummary;
  readonly after: CorrectionDaySummary;
  /** Every broken rule, in the order the submission reports them. */
  readonly errors: CorrectionRuleError[];
}

/**
 * Evaluates a correction of one employee's day (ATT-12): the rules of `correction-rules.ts` with
 * the stored data (the policy, the day's active events and the events of the days around it, the
 * pending and monthly corrections), and the day before and after by the ATT-07 computation. Runs
 * in the caller's tenant transaction; submissions and approvals hold the employee lock.
 */
@Injectable()
export class CorrectionEvaluator {
  constructor(
    private readonly db: DbContext,
    private readonly days: AttendanceDaysService,
    private readonly policies: AttendancePolicyService,
    private readonly timezones: AttendanceTimezone,
  ) {}

  async evaluate(
    companyId: string,
    employee: EmployeeRow,
    date: string,
    changes: readonly StoredCorrectionChange[],
    options: { mode: EvaluationMode; now: Date; excludeCorrectionId?: string },
  ): Promise<CorrectionEvaluation> {
    return this.db.withTenant(companyId, async (tx) => {
      const { now, mode } = options;
      const policy = await this.policies.policyOf(companyId);
      const active = await tx
        .select({
          id: attendanceEventsActive.id,
          kind: attendanceEventsActive.kind,
          occurredAt: attendanceEventsActive.occurredAt,
          source: attendanceEventsActive.source,
          flags: attendanceEventsActive.flags,
          timezone: attendanceEventsActive.timezone,
        })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employee.id),
            eq(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(asc(attendanceEventsActive.occurredAt), asc(attendanceEventsActive.id));
      const timezone =
        active[0]?.timezone ??
        (await this.days.dayTimezone(
          companyId,
          employee,
          await this.days.storedDay(companyId, employee.id, date),
        ));
      const today = localDateOf(timezone, now);
      const window = correctionWindow({
        today,
        windowDays: policy.correctionWindowDays,
        attendanceStartDate: policy.attendanceStartDate,
        joinDate: employee.joinDate,
        endDate: employee.endDate,
        hr: mode === 'hr',
      });
      const errors: CorrectionRuleError[] = [];
      if (mode !== 'apply' && !inWindow(date, window)) {
        errors.push({ code: 'CORRECTION_DATE_OUT_OF_WINDOW', earliestDate: window.earliestDate });
      }
      if (mode === 'self') {
        const [pending] = await tx
          .select({ id: attendanceCorrections.id })
          .from(attendanceCorrections)
          .where(
            and(
              eq(attendanceCorrections.companyId, companyId),
              eq(attendanceCorrections.employeeId, employee.id),
              eq(attendanceCorrections.localDate, date),
              eq(attendanceCorrections.status, 'pending'),
              options.excludeCorrectionId === undefined
                ? undefined
                : ne(attendanceCorrections.id, options.excludeCorrectionId),
            ),
          );
        if (pending !== undefined) {
          errors.push({ code: 'CORRECTION_PENDING_EXISTS', correctionId: pending.id });
        }
        const month = monthOf(date);
        const [counted] = await tx
          .select({ value: count() })
          .from(attendanceCorrections)
          .where(
            and(
              eq(attendanceCorrections.companyId, companyId),
              eq(attendanceCorrections.employeeId, employee.id),
              eq(attendanceCorrections.origin, 'self'),
              inArray(attendanceCorrections.status, ['pending', 'approved']),
              gte(attendanceCorrections.localDate, month.from),
              lte(attendanceCorrections.localDate, month.to),
              options.excludeCorrectionId === undefined
                ? undefined
                : ne(attendanceCorrections.id, options.excludeCorrectionId),
            ),
          );
        if (monthlyLimitReached(counted?.value ?? 0, policy.correctionMonthlyLimit)) {
          errors.push({
            code: 'CORRECTION_LIMIT_REACHED',
            limit: policy.correctionMonthlyLimit ?? 0,
          });
        }
      }
      const [previous] = await tx
        .select({ occurredAt: attendanceEventsActive.occurredAt })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employee.id),
            lt(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(desc(attendanceEventsActive.occurredAt))
        .limit(1);
      const [next] = await tx
        .select({ occurredAt: attendanceEventsActive.occurredAt })
        .from(attendanceEventsActive)
        .where(
          and(
            eq(attendanceEventsActive.companyId, companyId),
            eq(attendanceEventsActive.employeeId, employee.id),
            gt(attendanceEventsActive.localDate, date),
          ),
        )
        .orderBy(asc(attendanceEventsActive.occurredAt))
        .limit(1);
      const result = resultingDay({
        date,
        timezone,
        now,
        maxShiftHours: policy.maxShiftHours,
        active,
        previousLast: previous?.occurredAt ?? null,
        nextFirst: next?.occurredAt ?? null,
        changes,
      });
      errors.push(...result.errors);
      const flagsOf = new Map(active.map((event) => [event.id, event.flags]));
      const toDayEvents = (events: readonly (BeforeEvent | AfterEvent)[]): DayEvent[] =>
        events.map((event) => ({
          kind: event.kind,
          occurredAt: event.occurredAt,
          flags: event.id === null ? ['correction'] : (flagsOf.get(event.id) ?? []),
        }));
      const simulate = (events: DayEvent[]) =>
        this.days.simulate(companyId, employee, date, events, {
          now,
          timezone,
          corrected: false,
        });
      const beforeDay = await simulate(toDayEvents(result.before));
      const afterDay = await simulate(toDayEvents(result.after));
      return {
        timezone,
        window,
        result,
        before: summaryOf(beforeDay, result.before),
        after: summaryOf(afterDay, result.after),
        errors,
      };
    });
  }

  /** The employee's pending and approved own corrections of the month of `date` (card facts). */
  async monthCount(companyId: string, employeeId: string, date: string): Promise<number> {
    return this.db.withTenant(companyId, async (tx) => {
      const month = monthOf(date);
      const [row] = await tx
        .select({ value: count() })
        .from(attendanceCorrections)
        .where(
          and(
            eq(attendanceCorrections.companyId, companyId),
            eq(attendanceCorrections.employeeId, employeeId),
            eq(attendanceCorrections.origin, 'self'),
            inArray(attendanceCorrections.status, ['pending', 'approved']),
            gte(attendanceCorrections.localDate, month.from),
            lte(attendanceCorrections.localDate, month.to),
          ),
        );
      return row?.value ?? 0;
    });
  }

  /** The correction window of an employee today (the day detail's `canRequestCorrection`). */
  async windowOf(companyId: string, employee: EmployeeRow, now: Date): Promise<CorrectionWindow> {
    const policy = await this.policies.policyOf(companyId);
    const today = localDateOf(await this.timezones.of(companyId, employee), now);
    return correctionWindow({
      today,
      windowDays: policy.correctionWindowDays,
      attendanceStartDate: policy.attendanceStartDate,
      joinDate: employee.joinDate,
      endDate: employee.endDate,
    });
  }
}

/** A stored day summary: the computed day and its events, with what the correction changes. */
export function summaryOf(
  day: ComputedDay | null,
  events: readonly {
    readonly id: string | null;
    readonly kind: 'in' | 'out';
    readonly occurredAt: Date;
    readonly source: CorrectionDaySummary['events'][number]['source'];
    readonly change: 'none' | 'void' | 'add';
  }[],
): CorrectionDaySummary {
  return {
    status: day?.status ?? null,
    workedMinutes: day?.workedMinutes ?? 0,
    lateMinutes: day?.lateMinutes ?? 0,
    events: events.map((event) => ({
      id: event.id,
      kind: event.kind,
      occurredAt: event.occurredAt.toISOString(),
      source: event.source,
      change: event.change,
    })),
  };
}

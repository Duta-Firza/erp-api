import { Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, lte, ne } from 'drizzle-orm';
import { WorkingCalendar } from '../../attendance/calendar/working-calendar';
import { ClockService } from '../../attendance/clock/clock.service';
import { addDays, daysBetween, localDateOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import {
  type EmployeeRow,
  type HalfDayPart,
  type LeaveSettingsRow,
  leaveRequestDays,
  leaveRequests,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { LeaveFacts } from '../leave-facts';
import { LeaveLedgerService } from '../ledger/leave-ledger.service';
import { closeEntries, round2, scheduledGrants } from '../ledger/ledger-rules';
import {
  eligibilityDate,
  type LeavePolicy,
  type LeaveYear,
  leaveYearOf,
  nextLeaveYear,
} from '../policies/policy-rules';
import { type CountedDay, countDays, daysByPeriod, slotsOverlap } from './leave-counting';

export interface LeaveRequestInput {
  readonly leaveTypeId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly halfDayPart: HalfDayPart | null;
  readonly attachmentFileId?: string | null;
  readonly handoverEmployeeId?: string | null;
}

export interface EvaluatedType {
  readonly id: string;
  readonly name: string;
  readonly archived: boolean;
  readonly policy: LeavePolicy;
}

export interface RuleProblem {
  readonly code: string;
  readonly status: number;
  readonly members: Record<string, unknown>;
}

export interface PeriodEffect {
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly available: number;
  readonly requested: number;
  readonly after: number;
  readonly projected: boolean;
}

export interface Evaluation {
  readonly days: (CountedDay & { attendanceRecorded: boolean })[];
  readonly daysCount: number;
  readonly periods: PeriodEffect[];
  readonly attachment: { required: boolean; allowed: boolean };
  readonly warnings: { code: string; dates?: string[] }[];
  readonly errors: RuleProblem[];
}

const MAX_RANGE_DAYS = 366;
const MAX_AHEAD_DAYS = 365;

/**
 * Checks a leave request against every rule (LEV-02, LEV-04) and computes its counted days and its
 * effect on each leave year. The preview, the submission, HR recording and the approval re-check
 * share it. Reads run in the caller's tenant transaction.
 */
@Injectable()
export class LeaveRequestEvaluator {
  constructor(
    private readonly db: DbContext,
    private readonly calendar: WorkingCalendar,
    private readonly clock: ClockService,
    private readonly ledger: LeaveLedgerService,
    private readonly facts: LeaveFacts,
    private readonly companies: CompaniesService,
  ) {}

  async today(companyId: string, now: Date = new Date()): Promise<string> {
    return localDateOf((await this.companies.require(companyId)).defaultTimezone, now);
  }

  async evaluate(
    companyId: string,
    employee: EmployeeRow,
    type: EvaluatedType,
    settings: LeaveSettingsRow,
    input: LeaveRequestInput,
    options: { hr?: boolean; excludeRequestId?: string; today?: string } = {},
  ): Promise<Evaluation> {
    const today = options.today ?? (await this.today(companyId));
    const policy = type.policy;
    const errors: RuleProblem[] = [];
    const fail = (code: string, members: Record<string, unknown> = {}, status = 422) =>
      errors.push({ code, status, members });

    if (
      type.archived ||
      (!policy.selfService && options.hr !== true) ||
      !policy.eligibleEmploymentTypes.includes(employee.employmentType)
    ) {
      fail('LEAVE_TYPE_UNAVAILABLE');
    }
    const eligibleFrom = eligibilityDate(employee.joinDate, policy.eligibilityMonths);
    if (!policy.tracksBalance && input.startDate < eligibleFrom) {
      fail('LEAVE_NOT_ELIGIBLE', { eligibleFrom });
    }
    if (input.endDate < input.startDate) {
      fail('LEAVE_RANGE_INVALID');
      return {
        days: [],
        daysCount: 0,
        periods: [],
        attachment: { required: false, allowed: true },
        warnings: [],
        errors,
      };
    }
    if (
      daysBetween(input.startDate, input.endDate) + 1 > MAX_RANGE_DAYS ||
      input.startDate > addDays(today, MAX_AHEAD_DAYS)
    ) {
      fail('LEAVE_RANGE_TOO_LONG');
      return {
        days: [],
        daysCount: 0,
        periods: [],
        attachment: { required: false, allowed: true },
        warnings: [],
        errors,
      };
    }
    if (
      input.startDate < employee.joinDate ||
      (employee.endDate !== null && input.endDate > employee.endDate)
    ) {
      fail('LEAVE_OUTSIDE_EMPLOYMENT', { joinDate: employee.joinDate, endDate: employee.endDate });
    }
    if (input.startDate < settings.leaveStartDate) {
      fail('LEAVE_BEFORE_START_DATE', { leaveStartDate: settings.leaveStartDate });
    }
    if (input.halfDayPart !== null && (!policy.allowHalfDay || input.startDate !== input.endDate)) {
      fail('LEAVE_HALF_DAY_NOT_ALLOWED');
    }

    const calendar = await this.calendar.days(
      companyId,
      employee.id,
      input.startDate,
      input.endDate,
    );
    const counted = countDays({
      counting: policy.counting,
      halfDayPart: input.halfDayPart,
      leaveStartDate: settings.leaveStartDate,
      basis: settings.leaveYearBasis,
      joinDate: employee.joinDate,
      calendar,
    });
    const daysCount = round2(
      counted.filter((day) => day.counted).reduce((sum, day) => sum + day.amount, 0),
    );
    if (daysCount === 0 && errors.length === 0) {
      fail('LEAVE_NO_WORKING_DAYS');
    }
    if (options.hr !== true) {
      if (policy.minNoticeDays > 0 && input.startDate < addDays(today, policy.minNoticeDays)) {
        fail('LEAVE_NOTICE_TOO_SHORT', { earliestStartDate: addDays(today, policy.minNoticeDays) });
      }
      if (input.startDate < addDays(today, -policy.maxBackdateDays) && policy.minNoticeDays === 0) {
        fail('LEAVE_BACKDATE_TOO_FAR', {
          earliestStartDate: addDays(today, -policy.maxBackdateDays),
        });
      }
    }
    if (policy.maxDaysPerRequest !== null && daysCount > policy.maxDaysPerRequest) {
      fail('LEAVE_MAX_DAYS_EXCEEDED', { maxDays: policy.maxDaysPerRequest });
    }
    const others = await this.otherActiveDays(companyId, employee.id, options.excludeRequestId);
    if (policy.periodLimitDays !== null && policy.periodLimitUnit !== null) {
      const limit = policy.periodLimitDays;
      const sameType = others.filter((day) => day.leaveTypeId === type.id);
      const windowOf = (date: string, periodStart: string) =>
        policy.periodLimitUnit === 'month'
          ? date.slice(0, 7)
          : policy.periodLimitUnit === 'leave_year'
            ? periodStart
            : 'all';
      const used = new Map<string, number>();
      for (const day of sameType) {
        const key = windowOf(day.date, day.periodStart);
        used.set(key, round2((used.get(key) ?? 0) + day.amount));
      }
      const requested = new Map<string, number>();
      for (const day of counted.filter((item) => item.counted)) {
        const key = windowOf(day.date, day.periodStart);
        requested.set(key, round2((requested.get(key) ?? 0) + day.amount));
      }
      for (const [key, amount] of requested) {
        const usedDays = used.get(key) ?? 0;
        if (usedDays + amount > limit) {
          fail('LEAVE_PERIOD_LIMIT_EXCEEDED', {
            limitDays: limit,
            usedDays,
            unit: policy.periodLimitUnit,
          });
          break;
        }
      }
    }
    // HR-recorded leave (LEV-08) never requires an attachment.
    const required =
      options.hr !== true &&
      (policy.attachmentMode === 'required' ||
        (policy.attachmentMode === 'optional' &&
          policy.attachmentRequiredFromDays !== null &&
          daysCount >= policy.attachmentRequiredFromDays));
    const hasAttachment = input.attachmentFileId !== undefined && input.attachmentFileId !== null;
    if (required && !hasAttachment) {
      fail('LEAVE_ATTACHMENT_REQUIRED');
    }
    if (policy.attachmentMode === 'none' && hasAttachment) {
      fail('LEAVE_ATTACHMENT_NOT_ALLOWED');
    }

    const periods = policy.tracksBalance
      ? await this.periodEffects(
          companyId,
          employee,
          type,
          settings,
          counted,
          today,
          options.excludeRequestId,
        )
      : [];
    for (const period of periods) {
      if (period.after < -policy.negativeLimitDays) {
        fail('LEAVE_BALANCE_INSUFFICIENT', {
          periodStart: period.periodStart,
          available: period.available,
          requested: period.requested,
        });
        break;
      }
    }
    const conflicts = counted
      .filter((day) => day.counted && day.portion !== null)
      .flatMap((day) =>
        others
          .filter(
            (other) =>
              other.date === day.date && slotsOverlap(other.portion, day.portion ?? 'full'),
          )
          .map((other) => ({ requestId: other.leaveRequestId, date: day.date })),
      );
    if (conflicts.length > 0) {
      fail('LEAVE_OVERLAP', { conflicts }, 409);
    }

    const recorded = await this.clock.eventDays(
      companyId,
      [employee.id],
      input.startDate,
      input.endDate,
    );
    const days = counted.map((day) => ({
      ...day,
      attendanceRecorded: recorded.has(`${employee.id}|${day.date}`),
    }));
    const warnings: { code: string; dates?: string[] }[] = [];
    const recordedDates = days
      .filter((day) => day.counted && day.attendanceRecorded)
      .map((day) => day.date);
    if (recordedDates.length > 0) {
      warnings.push({ code: 'attendance_recorded', dates: recordedDates });
    }
    if (input.handoverEmployeeId !== undefined && input.handoverEmployeeId !== null) {
      const handoverDays = await this.otherActiveDays(companyId, input.handoverEmployeeId);
      const overlap = handoverDays
        .filter((day) => day.date >= input.startDate && day.date <= input.endDate)
        .map((day) => day.date);
      if (overlap.length > 0) {
        warnings.push({ code: 'handover_on_leave', dates: [...new Set(overlap)] });
      }
    }
    return {
      days,
      daysCount,
      periods,
      attachment: { required, allowed: policy.attachmentMode !== 'none' },
      warnings,
      errors,
    };
  }

  /**
   * The effect on each leave year the request touches (LEV-04 "Available balance"): the balance,
   * plus the grants still due before the requested days, plus the projected carry-in into a year
   * that has not started, minus the other pending days.
   */
  async periodEffects(
    companyId: string,
    employee: EmployeeRow,
    type: EvaluatedType,
    settings: LeaveSettingsRow,
    counted: readonly Pick<
      CountedDay,
      'date' | 'counted' | 'amount' | 'periodStart' | 'periodEnd'
    >[],
    today: string,
    excludeRequestId?: string,
  ): Promise<PeriodEffect[]> {
    const pendingAll = await this.facts.pendingDays(
      companyId,
      employee.id,
      type.id,
      excludeRequestId,
    );
    const grantContext = {
      employeeId: employee.id,
      leaveTypeId: type.id,
      policy: type.policy,
      basis: settings.leaveYearBasis,
      joinDate: employee.joinDate,
      endDate: employee.endDate,
      startDate: settings.leaveStartDate,
    };
    const rows = await this.ledger.rowsOf(companyId, employee.id, type.id);
    const balanceOf = (start: string) =>
      round2(
        rows.filter((row) => row.periodStart === start).reduce((sum, row) => sum + row.days, 0),
      );
    const current = leaveYearOf(today, settings.leaveYearBasis, employee.joinDate);
    const requestedIn = (start: string) =>
      round2(
        counted
          .filter((day) => day.counted && day.periodStart === start)
          .reduce((sum, day) => sum + day.amount, 0),
      );
    const projectedGrants = (period: LeaveYear, upTo: string) =>
      round2(
        scheduledGrants(grantContext, addDays(today, 1), upTo)
          .filter((entry) => entry.period.start === period.start)
          .reduce((sum, entry) => sum + entry.days, 0),
      );
    const effects: PeriodEffect[] = [];
    for (const period of daysByPeriod(counted)) {
      const year = { start: period.periodStart, end: period.periodEnd };
      const lastDay =
        counted.filter((day) => day.counted && day.periodStart === year.start).at(-1)?.date ??
        year.end;
      const grants = projectedGrants(year, lastDay);
      let carryIn = 0;
      if (year.start > today) {
        const currentAvailable = round2(
          balanceOf(current.start) +
            projectedGrants(current, current.end) -
            (pendingAll.get(current.start) ?? 0) -
            requestedIn(current.start),
        );
        const next = nextLeaveYear(current, settings.leaveYearBasis, employee.joinDate);
        if (next.start === year.start) {
          const alreadyCarried = -round2(
            rows
              .filter(
                (row) =>
                  row.periodStart === current.start &&
                  row.entryType === 'carry_over' &&
                  row.days < 0,
              )
              .reduce((sum, row) => sum + row.days, 0),
          );
          carryIn = round2(
            closeEntries({
              remaining: currentAvailable,
              alreadyCarried,
              carryOverMaxDays: type.policy.carryOverMaxDays,
              carryOverExpiryMonths: type.policy.carryOverExpiryMonths,
              period: current,
              next,
              keyPrefix: 'projection',
            })
              .filter((entry) => entry.period.start === next.start)
              .reduce((sum, entry) => sum + entry.days, 0),
          );
        }
      }
      const available = round2(
        balanceOf(year.start) + grants + carryIn - (pendingAll.get(year.start) ?? 0),
      );
      effects.push({
        periodStart: year.start,
        periodEnd: year.end,
        available,
        requested: period.days,
        after: round2(available - period.days),
        projected: grants !== 0 || carryIn !== 0,
      });
    }
    return effects;
  }

  /** The employee's active days of other pending or approved requests. */
  async otherActiveDays(companyId: string, employeeId: string, excludeRequestId?: string) {
    return this.db
      .requireTransaction()
      .select({
        leaveRequestId: leaveRequestDays.leaveRequestId,
        leaveTypeId: leaveRequests.leaveTypeId,
        date: leaveRequestDays.date,
        portion: leaveRequestDays.portion,
        amount: leaveRequestDays.amount,
        periodStart: leaveRequestDays.periodStart,
      })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.employeeId, employeeId),
          eq(leaveRequestDays.active, true),
          inArray(leaveRequests.status, ['pending', 'approved']),
          excludeRequestId === undefined
            ? undefined
            : ne(leaveRequestDays.leaveRequestId, excludeRequestId),
        ),
      );
  }

  /** Active days of approved or pending requests of employees between two dates (calendars). */
  async activeDaysBetween(
    companyId: string,
    employeeIds: readonly string[] | 'all',
    from: string,
    to: string,
  ) {
    return this.db
      .requireTransaction()
      .select({ day: leaveRequestDays, request: leaveRequests })
      .from(leaveRequestDays)
      .innerJoin(
        leaveRequests,
        and(
          eq(leaveRequests.companyId, leaveRequestDays.companyId),
          eq(leaveRequests.id, leaveRequestDays.leaveRequestId),
        ),
      )
      .where(
        and(
          eq(leaveRequestDays.companyId, companyId),
          eq(leaveRequestDays.active, true),
          gte(leaveRequestDays.date, from),
          lte(leaveRequestDays.date, to),
          employeeIds === 'all'
            ? undefined
            : inArray(leaveRequestDays.employeeId, [...employeeIds]),
        ),
      );
  }
}

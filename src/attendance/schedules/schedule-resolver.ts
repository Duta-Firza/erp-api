import { Injectable } from '@nestjs/common';
import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { employeeSchedules, type WorkScheduleRow, workSchedules } from '../../db/schema';
import {
  type AssignmentSpan,
  assignmentOn,
  fromStoredDays,
  type WeekSchedule,
} from './schedule-rules';

/** The schedule in force for an employee on a date, and where it comes from. */
export interface ResolvedSchedule {
  readonly schedule: WorkScheduleRow;
  readonly week: WeekSchedule;
  readonly source: 'assignment' | 'default';
  readonly assignment: AssignmentSpan | null;
}

/**
 * The schedule resolver (ATT-02): the assignment covering a local date, else the company default.
 * Shared by clock events (ATT-04) and the daily status (ATT-07). Reads run in the company's tenant
 * context, joining the caller's transaction. Lateness thresholds are the pure functions of
 * `schedule-rules.ts`.
 */
@Injectable()
export class ScheduleResolver {
  constructor(private readonly db: DbContext) {}

  /** `null` only for a company without a default schedule (created outside the API). */
  async scheduleFor(
    companyId: string,
    employeeId: string,
    date: string,
  ): Promise<ResolvedSchedule | null> {
    return this.db.withTenant(companyId, async (tx) => {
      const [assigned] = await tx
        .select({ assignment: employeeSchedules, schedule: workSchedules })
        .from(employeeSchedules)
        .innerJoin(
          workSchedules,
          and(
            eq(workSchedules.companyId, employeeSchedules.companyId),
            eq(workSchedules.id, employeeSchedules.scheduleId),
          ),
        )
        .where(
          and(
            eq(employeeSchedules.companyId, companyId),
            eq(employeeSchedules.employeeId, employeeId),
            lte(employeeSchedules.effectiveFrom, date),
            or(isNull(employeeSchedules.effectiveTo), gte(employeeSchedules.effectiveTo, date)),
          ),
        );
      if (assigned !== undefined) {
        const { assignment, schedule } = assigned;
        return {
          schedule,
          week: fromStoredDays(schedule.type, schedule.days),
          source: 'assignment',
          assignment: {
            id: assignment.id,
            scheduleId: assignment.scheduleId,
            effectiveFrom: assignment.effectiveFrom,
            effectiveTo: assignment.effectiveTo,
          },
        };
      }
      const [fallback] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)));
      return fallback === undefined
        ? null
        : {
            schedule: fallback,
            week: fromStoredDays(fallback.type, fallback.days),
            source: 'default',
            assignment: null,
          };
    });
  }

  /**
   * The schedule in force on each date of a range, read once (ATT-08 month views): the assignment
   * covering the date, else the company default.
   */
  async timeline(
    companyId: string,
    employeeId: string,
    from: string,
    to: string,
  ): Promise<(date: string) => ResolvedSchedule | null> {
    return this.db.withTenant(companyId, async (tx) => {
      const assigned = await tx
        .select({ assignment: employeeSchedules, schedule: workSchedules })
        .from(employeeSchedules)
        .innerJoin(
          workSchedules,
          and(
            eq(workSchedules.companyId, employeeSchedules.companyId),
            eq(workSchedules.id, employeeSchedules.scheduleId),
          ),
        )
        .where(
          and(
            eq(employeeSchedules.companyId, companyId),
            eq(employeeSchedules.employeeId, employeeId),
            lte(employeeSchedules.effectiveFrom, to),
            or(isNull(employeeSchedules.effectiveTo), gte(employeeSchedules.effectiveTo, from)),
          ),
        );
      const [fallback] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)));
      const spans = assigned.map(({ assignment, schedule }) => ({
        id: assignment.id,
        scheduleId: assignment.scheduleId,
        effectiveFrom: assignment.effectiveFrom,
        effectiveTo: assignment.effectiveTo,
        schedule,
      }));
      return (date) => {
        const span = assignmentOn(spans, date);
        if (span !== undefined) {
          const { schedule, ...assignment } = span;
          return {
            schedule,
            week: fromStoredDays(schedule.type, schedule.days),
            source: 'assignment',
            assignment,
          };
        }
        return fallback === undefined
          ? null
          : {
              schedule: fallback,
              week: fromStoredDays(fallback.type, fallback.days),
              source: 'default',
              assignment: null,
            };
      };
    });
  }
}

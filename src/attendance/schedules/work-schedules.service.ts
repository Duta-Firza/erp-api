import { Injectable } from '@nestjs/common';
import { and, asc, countDistinct, desc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  employeeSchedules,
  type IsoWeekday,
  type ScheduleType,
  type WorkScheduleRow,
  workSchedules,
} from '../../db/schema';
import { CompanySettingsService } from '../../org/company-settings/company-settings.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { WorkCalendarChanges } from '../calendar/work-calendar-changes';
import { AttendanceTimezone } from '../time/attendance-timezone';
import {
  defaultWeek,
  followWorkWeek,
  fromStoredDays,
  normalizeWeek,
  type ScheduleDayInput,
  toStoredDays,
  type WeekdayKey,
  type WeekSchedule,
  workingWeekdays,
} from './schedule-rules';

export interface WorkScheduleInput {
  readonly code: string;
  readonly name: string;
  readonly type: ScheduleType;
  readonly days: Readonly<Record<WeekdayKey, ScheduleDayInput>>;
  readonly breakMinutes: number;
  readonly lateGraceMinutes: number;
  readonly earlyOutGraceMinutes: number;
}

export type WorkSchedulePatch = Partial<WorkScheduleInput>;

/** A schedule with its days in the API form and its assigned-employee count. */
export interface WorkScheduleView {
  readonly row: WorkScheduleRow;
  readonly week: WeekSchedule;
  readonly assignedEmployeeCount: number;
}

/** The code and name of the default schedule every company starts with (ATT-02). */
export const DEFAULT_SCHEDULE = {
  code: 'REGULER',
  name: 'Reguler',
  breakMinutes: 60,
  lateGraceMinutes: 0,
  earlyOutGraceMinutes: 0,
} as const;

const CODE_KEY = 'work_schedules_company_code_key';

/**
 * Work schedules (ATT-02), a tenant table. Every method runs in the company's tenant context and
 * joins the request's transaction. Exactly one schedule per company is the default; its working
 * days and the company work week (ORG-07) are one setting, kept in sync in both directions in the
 * same transaction. Writes that can touch the default lock the company settings row first, so the
 * two directions always lock in the same order.
 */
@Injectable()
export class WorkSchedulesService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly settings: CompanySettingsService,
    private readonly timezone: AttendanceTimezone,
    private readonly calendarChanges: WorkCalendarChanges,
  ) {}

  /** The default first, then by name. Archived schedules only with `includeArchived`. */
  async list(companyId: string, includeArchived: boolean): Promise<WorkScheduleView[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select()
        .from(workSchedules)
        .where(
          and(
            eq(workSchedules.companyId, companyId),
            includeArchived ? undefined : isNull(workSchedules.archivedAt),
          ),
        )
        .orderBy(desc(workSchedules.isDefault), asc(workSchedules.name), asc(workSchedules.id));
      return this.views(tx, companyId, rows);
    });
  }

  /** The schedule, or `404 NOT_FOUND`. */
  async get(companyId: string, id: string): Promise<WorkScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, id)));
      if (row === undefined) {
        throw notFound();
      }
      const [view] = await this.views(tx, companyId, [row]);
      if (view === undefined) {
        throw notFound();
      }
      return view;
    });
  }

  /** Views of rows already read, with their counts. */
  async viewsOf(companyId: string, rows: readonly WorkScheduleRow[]): Promise<WorkScheduleView[]> {
    return this.db.withTenant(companyId, (tx) => this.views(tx, companyId, rows));
  }

  /** The company's default schedule, or `undefined` (a company created outside the API). */
  async findDefault(companyId: string): Promise<WorkScheduleRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)));
      return row;
    });
  }

  async create(companyId: string, input: WorkScheduleInput): Promise<WorkScheduleView> {
    const week = normalizeWeek(input.type, input.days);
    return this.db.withTenant(companyId, async (tx) => {
      await this.requireFreeCode(tx, companyId, input.code);
      const actor = currentUserId();
      const row = await writeOrMapConflict(() =>
        tx
          .insert(workSchedules)
          .values({
            companyId,
            code: input.code,
            name: input.name,
            type: input.type,
            days: toStoredDays(input.type, week),
            breakMinutes: input.breakMinutes,
            lateGraceMinutes: input.lateGraceMinutes,
            earlyOutGraceMinutes: input.earlyOutGraceMinutes,
            createdBy: actor,
            updatedBy: actor,
          })
          .returning(),
      );
      await this.audit.record({
        entityType: 'work_schedule',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues(auditedFields(row)),
      });
      return { row, week, assignedEmployeeCount: 0 };
    });
  }

  /**
   * Updates the given fields, audited with a diff. When the default schedule's working days change,
   * the company work week follows in the same transaction (audited as `company_settings · update`).
   */
  async update(companyId: string, id: string, patch: WorkSchedulePatch): Promise<WorkScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.settings.lockWorkWeek(companyId);
      const before = await this.lock(tx, companyId, id);
      const type = patch.type ?? before.type;
      const week =
        patch.days !== undefined
          ? normalizeWeek(type, patch.days)
          : patch.type !== undefined && patch.type !== before.type
            ? normalizeWeek(type, fromStoredDays(before.type, before.days))
            : fromStoredDays(before.type, before.days);
      if (patch.code !== undefined && patch.code !== before.code) {
        await this.requireFreeCode(tx, companyId, patch.code);
      }
      const fields = {
        ...(patch.code === undefined ? {} : { code: patch.code }),
        ...(patch.name === undefined ? {} : { name: patch.name }),
        type,
        days: toStoredDays(type, week),
        ...(patch.breakMinutes === undefined ? {} : { breakMinutes: patch.breakMinutes }),
        ...(patch.lateGraceMinutes === undefined
          ? {}
          : { lateGraceMinutes: patch.lateGraceMinutes }),
        ...(patch.earlyOutGraceMinutes === undefined
          ? {}
          : { earlyOutGraceMinutes: patch.earlyOutGraceMinutes }),
      };
      const changes = diffChanges(auditedFields(before), fields);
      if (!hasChanges(changes)) {
        const [view] = await this.views(tx, companyId, [before]);
        return view ?? { row: before, week, assignedEmployeeCount: 0 };
      }
      const after = await writeOrMapConflict(() =>
        tx
          .update(workSchedules)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, id)))
          .returning(),
      );
      await this.audit.record({
        entityType: 'work_schedule',
        entityId: id,
        action: 'update',
        companyId,
        changes,
      });
      if ('days' in changes || 'type' in changes) {
        // ATT-13: leave on the schedule's working days is recounted from today (LEV-05).
        await this.calendarChanges.changed({
          companyId,
          employeeIds: 'all',
          from: await this.timezone.companyToday(companyId),
          to: null,
        });
      }
      if (after.isDefault) {
        await this.settings.update(
          companyId,
          { workWeek: workingWeekdays(week) },
          { via: 'work_schedule' },
        );
      }
      const [view] = await this.views(tx, companyId, [after]);
      return view ?? { row: after, week, assignedEmployeeCount: 0 };
    });
  }

  /**
   * Archives a schedule. The default (`422 SCHEDULE_IS_DEFAULT`) and a schedule with a current or
   * future assignment (`422 SCHEDULE_IN_USE`) cannot be archived.
   */
  async archive(companyId: string, id: string): Promise<WorkScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt !== null) {
        throw conflictProblem('SCHEDULE_ALREADY_ARCHIVED', 'The schedule is archived.');
      }
      if (before.isDefault) {
        throw unprocessable(
          'SCHEDULE_IS_DEFAULT',
          'The default schedule cannot be archived. Make another one the default first.',
        );
      }
      const today = await this.timezone.companyToday(companyId);
      const counts = await this.assignedCounts(tx, companyId, [id], today);
      if ((counts.get(id) ?? 0) > 0) {
        throw unprocessable(
          'SCHEDULE_IN_USE',
          'Employees have a current or upcoming assignment of this schedule.',
          { assignedEmployeeCount: counts.get(id) ?? 0 },
        );
      }
      return this.setArchived(tx, companyId, before, true);
    });
  }

  async restore(companyId: string, id: string): Promise<WorkScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      const before = await this.lock(tx, companyId, id);
      if (before.archivedAt === null) {
        throw conflictProblem('SCHEDULE_NOT_ARCHIVED', 'The schedule is not archived.');
      }
      return this.setArchived(tx, companyId, before, false);
    });
  }

  /**
   * Makes the schedule the company default ("Jadikan default"): the old default stops being one, and
   * the company work week becomes the new default's working days. Archived schedules answer
   * `422 SCHEDULE_ARCHIVED`; the current default is returned unchanged.
   */
  async makeDefault(companyId: string, id: string): Promise<WorkScheduleView> {
    return this.db.withTenant(companyId, async (tx) => {
      await this.settings.lockWorkWeek(companyId);
      const target = await this.lock(tx, companyId, id);
      if (target.archivedAt !== null) {
        throw archivedProblem();
      }
      if (!target.isDefault) {
        const [previous] = await tx
          .update(workSchedules)
          .set({ isDefault: false, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)))
          .returning({ id: workSchedules.id });
        const [after] = await tx
          .update(workSchedules)
          .set({ isDefault: true, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, id)))
          .returning();
        if (after === undefined) {
          throw notFound();
        }
        await this.audit.record({
          entityType: 'work_schedule',
          entityId: id,
          action: 'make_default',
          companyId,
          changes: { isDefault: { from: false, to: true } },
          metadata: { previousDefaultId: previous?.id ?? null },
        });
        await this.settings.update(
          companyId,
          { workWeek: workingWeekdays(fromStoredDays(after.type, after.days)) },
          { via: 'work_schedule' },
        );
        const [view] = await this.views(tx, companyId, [after]);
        if (view !== undefined) {
          return view;
        }
      }
      const [view] = await this.views(tx, companyId, [target]);
      if (view === undefined) {
        throw notFound();
      }
      return view;
    });
  }

  /**
   * Creates the default schedule "Reguler" of a company (ATT-02): fixed, the company work week,
   * 08:00 to 17:00 with a 60-minute break and no grace. Does nothing when the company has a default.
   * Runs in the company's tenant transaction (company creation, ORG-02).
   */
  async createDefault(
    companyId: string,
    workWeek: readonly IsoWeekday[],
  ): Promise<WorkScheduleRow | undefined> {
    return this.db.withTenant(companyId, async (tx) => {
      const [existing] = await tx
        .select({ id: workSchedules.id })
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)));
      if (existing !== undefined) {
        return undefined;
      }
      const week = defaultWeek(workWeek);
      const [row] = await tx
        .insert(workSchedules)
        .values({
          companyId,
          code: DEFAULT_SCHEDULE.code,
          name: DEFAULT_SCHEDULE.name,
          type: 'fixed',
          days: toStoredDays('fixed', week),
          breakMinutes: DEFAULT_SCHEDULE.breakMinutes,
          lateGraceMinutes: DEFAULT_SCHEDULE.lateGraceMinutes,
          earlyOutGraceMinutes: DEFAULT_SCHEDULE.earlyOutGraceMinutes,
          isDefault: true,
        })
        .returning();
      if (row === undefined) {
        throw new Error('insert into work_schedules returned nothing');
      }
      await this.audit.record({
        entityType: 'work_schedule',
        entityId: row.id,
        action: 'create',
        companyId,
        changes: createdValues({ ...auditedFields(row), isDefault: true }),
      });
      return row;
    });
  }

  /**
   * The default schedule follows a work week change (ORG-07): removed days become days off, added
   * days copy the first working day. Audited as `work_schedule · update` (`metadata.via`). Runs in
   * the transaction of the settings change; a default that already matches is left alone.
   */
  async followWorkWeek(companyId: string, workWeek: readonly IsoWeekday[]): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const [before] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.isDefault, true)))
        .for('update');
      if (before === undefined) {
        return;
      }
      const week = fromStoredDays(before.type, before.days);
      if (sameDays(workingWeekdays(week), workWeek)) {
        return;
      }
      const days = toStoredDays(before.type, followWorkWeek(week, workWeek));
      await tx
        .update(workSchedules)
        .set({ days, updatedAt: new Date(), updatedBy: currentUserId() })
        .where(eq(workSchedules.id, before.id));
      await this.audit.record({
        entityType: 'work_schedule',
        entityId: before.id,
        action: 'update',
        companyId,
        changes: diffChanges({ days: before.days }, { days }),
        metadata: { via: 'company_settings' },
      });
      await this.calendarChanges.changed({
        companyId,
        employeeIds: 'all',
        from: await this.timezone.companyToday(companyId),
        to: null,
      });
    });
  }

  /**
   * The schedule locked for an assignment, or `404`; archived schedules answer
   * `422 SCHEDULE_ARCHIVED`.
   */
  async requireAssignable(companyId: string, id: string): Promise<WorkScheduleRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(workSchedules)
        .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, id)))
        .for('share');
      if (row === undefined) {
        throw notFound();
      }
      if (row.archivedAt !== null) {
        throw archivedProblem();
      }
      return row;
    });
  }

  private async setArchived(
    tx: Transaction,
    companyId: string,
    before: WorkScheduleRow,
    archive: boolean,
  ): Promise<WorkScheduleView> {
    const now = new Date();
    const [after] = await tx
      .update(workSchedules)
      .set({ archivedAt: archive ? now : null, updatedAt: now, updatedBy: currentUserId() })
      .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, before.id)))
      .returning();
    if (after === undefined) {
      throw notFound();
    }
    await this.audit.record({
      entityType: 'work_schedule',
      entityId: before.id,
      action: archive ? 'archive' : 'restore',
      companyId,
      changes: diffChanges(before, { archivedAt: after.archivedAt }),
    });
    const [view] = await this.views(tx, companyId, [after]);
    if (view === undefined) {
      throw notFound();
    }
    return view;
  }

  private async views(
    tx: Transaction,
    companyId: string,
    rows: readonly WorkScheduleRow[],
  ): Promise<WorkScheduleView[]> {
    const today = await this.timezone.companyToday(companyId);
    const counts = await this.assignedCounts(
      tx,
      companyId,
      rows.map((row) => row.id),
      today,
    );
    return rows.map((row) => ({
      row,
      week: fromStoredDays(row.type, row.days),
      assignedEmployeeCount: counts.get(row.id) ?? 0,
    }));
  }

  /** Employees with a current or upcoming assignment of each schedule. */
  private async assignedCounts(
    tx: Transaction,
    companyId: string,
    ids: readonly string[],
    today: string,
  ): Promise<Map<string, number>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await tx
      .select({
        scheduleId: employeeSchedules.scheduleId,
        count: countDistinct(employeeSchedules.employeeId),
      })
      .from(employeeSchedules)
      .where(
        and(
          eq(employeeSchedules.companyId, companyId),
          inArray(employeeSchedules.scheduleId, [...ids]),
          or(isNull(employeeSchedules.effectiveTo), gte(employeeSchedules.effectiveTo, today)),
        ),
      )
      .groupBy(employeeSchedules.scheduleId);
    return new Map(rows.map((row) => [row.scheduleId, row.count]));
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<WorkScheduleRow> {
    const [row] = await tx
      .select()
      .from(workSchedules)
      .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  private async requireFreeCode(tx: Transaction, companyId: string, code: string): Promise<void> {
    const [taken] = await tx
      .select({ id: workSchedules.id })
      .from(workSchedules)
      .where(and(eq(workSchedules.companyId, companyId), eq(workSchedules.code, code)));
    if (taken !== undefined) {
      throw codeTaken();
    }
  }
}

/** A `422` problem with a stable code (and optional extension members). */
function unprocessable(
  code: string,
  detail: string,
  extensions?: Readonly<Record<string, unknown>>,
): ProblemException {
  return new ProblemException({
    status: 422,
    code,
    detail,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function sameDays(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((day, index) => day === b[index]);
}

function auditedFields(row: WorkScheduleRow) {
  return {
    code: row.code,
    name: row.name,
    type: row.type,
    days: row.days,
    breakMinutes: row.breakMinutes,
    lateGraceMinutes: row.lateGraceMinutes,
    earlyOutGraceMinutes: row.earlyOutGraceMinutes,
  };
}

async function writeOrMapConflict(
  write: () => Promise<WorkScheduleRow[]>,
): Promise<WorkScheduleRow> {
  try {
    const [row] = await write();
    if (row === undefined) {
      throw notFound();
    }
    return row;
  } catch (error) {
    if (uniqueViolationConstraint(error) === CODE_KEY) {
      throw codeTaken();
    }
    throw error;
  }
}

function codeTaken() {
  return fieldProblem(
    'SCHEDULE_CODE_TAKEN',
    'code',
    'Another schedule of this company already uses this code.',
  );
}

function archivedProblem() {
  return unprocessable('SCHEDULE_ARCHIVED', 'The schedule is archived.');
}

function notFound() {
  return notFoundProblem('The work schedule does not exist.');
}

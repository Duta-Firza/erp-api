import { Injectable } from '@nestjs/common';
import { and, asc, eq, gte, inArray, isNull, lte, ne, type SQL, sql } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { uniqueViolationConstraint } from '../../db/errors';
import {
  type GroupHolidayType,
  type HolidayExclusionRow,
  type HolidayRow,
  holidayExclusions,
  holidays,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { GroupSettingsService } from '../../org/group-settings/group-settings.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { WorkCalendarChanges } from '../calendar/work-calendar-changes';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { addDays, localDateOf, yearBounds } from '../time/local-time';
import { holidayDates, holidayDuplicate } from './holiday-rules';

/** The calendar a holiday belongs to: a company's ID, or `null` for the group calendar. */
type Calendar = string | null;

export interface GroupHolidayInput {
  readonly name: string;
  readonly type: GroupHolidayType;
  readonly startDate: string;
  readonly endDate?: string | undefined;
}

export interface GroupHolidayPatch {
  readonly name?: string | undefined;
  readonly date?: string | undefined;
  readonly type?: GroupHolidayType | undefined;
}

export interface CompanyHolidayInput {
  readonly name: string;
  readonly startDate: string;
  readonly endDate?: string | undefined;
}

export interface CompanyHolidayPatch {
  readonly name?: string | undefined;
  readonly date?: string | undefined;
}

const UNIQUE_NAME_PER_DATE = 'holidays_calendar_date_name_key';

/**
 * Holidays (ATT-01): the group calendar of national holidays and collective leave, each company's
 * own holidays, and a company's observance of group holidays (`holiday_exclusions`). Group rows are
 * written in the group context only (after the endpoint's group permission check); company rows and
 * exclusions in the company's tenant context, joining the request's transaction. Rows are archived,
 * never deleted. The effective calendar is read through `HolidayCalendar`.
 */
@Injectable()
export class HolidaysService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly groupSettings: GroupSettingsService,
    private readonly companies: CompaniesService,
    private readonly jobs: AttendanceJobs,
    private readonly calendarChanges: WorkCalendarChanges,
  ) {}

  /** The current year in the group timezone (the default of `/group/holidays`). */
  async currentGroupYear(now: Date = new Date()): Promise<number> {
    const { defaultTimezone } = await this.groupSettings.get();
    return Number(localDateOf(defaultTimezone, now).slice(0, 4));
  }

  /** The current year in the company timezone (the default of `/holidays`). */
  async currentCompanyYear(companyId: string, now: Date = new Date()): Promise<number> {
    const { defaultTimezone } = await this.companies.require(companyId);
    return Number(localDateOf(defaultTimezone, now).slice(0, 4));
  }

  /** The group calendar of one year, sorted by date. Group rows are readable from any context. */
  async listGroup(year: number, includeArchived: boolean): Promise<HolidayRow[]> {
    const { from, to } = yearBounds(year);
    return this.db.executor
      .select()
      .from(holidays)
      .where(
        and(
          isNull(holidays.companyId),
          gte(holidays.date, from),
          lte(holidays.date, to),
          includeArchived ? undefined : isNull(holidays.archivedAt),
        ),
      )
      .orderBy(asc(holidays.date), asc(holidays.name), asc(holidays.id));
  }

  /** Adds a group holiday on one date or each date of a range, all or nothing. */
  async createGroup(input: GroupHolidayInput): Promise<HolidayRow[]> {
    return this.create(null, input.name, input.type, holidayDates(input.startDate, input.endDate));
  }

  async updateGroup(id: string, patch: GroupHolidayPatch): Promise<HolidayRow> {
    return this.update(null, id, patch);
  }

  async archiveGroup(id: string): Promise<HolidayRow> {
    return this.setArchived(null, id, true);
  }

  async restoreGroup(id: string): Promise<HolidayRow> {
    return this.setArchived(null, id, false);
  }

  /** Adds a company holiday on one date or each date of a range, all or nothing. */
  async createCompany(companyId: string, input: CompanyHolidayInput): Promise<HolidayRow[]> {
    return this.create(
      companyId,
      input.name,
      'company',
      holidayDates(input.startDate, input.endDate),
    );
  }

  /** Changes a company holiday. Group rows answer `404` here. */
  async updateCompany(
    companyId: string,
    id: string,
    patch: CompanyHolidayPatch,
  ): Promise<HolidayRow> {
    return this.update(companyId, id, patch);
  }

  async archiveCompany(companyId: string, id: string): Promise<HolidayRow> {
    return this.setArchived(companyId, id, true);
  }

  async restoreCompany(companyId: string, id: string): Promise<HolidayRow> {
    return this.setArchived(companyId, id, false);
  }

  /**
   * Sets whether the company observes a group holiday ("Diliburkan"). Switching it off stores an
   * exclusion with the optional reason; switching it back on deletes the exclusion. Both are
   * audited; a call that changes nothing writes nothing. Company holidays, archived group holidays
   * and unknown IDs answer `404`.
   */
  async setObservance(
    companyId: string,
    holidayId: string,
    observed: boolean,
    reason: string | null,
  ): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      // A plain read: group rows cannot be locked from a tenant context (their update policy).
      const [holiday] = await tx
        .select()
        .from(holidays)
        .where(
          and(eq(holidays.id, holidayId), isNull(holidays.companyId), isNull(holidays.archivedAt)),
        );
      if (holiday === undefined) {
        throw notFound();
      }
      const [existing] = await tx
        .select()
        .from(holidayExclusions)
        .where(
          and(
            eq(holidayExclusions.companyId, companyId),
            eq(holidayExclusions.holidayId, holidayId),
          ),
        )
        .for('update');
      const about = { holidayId, date: holiday.date, name: holiday.name };
      if (observed) {
        if (existing !== undefined) {
          await this.recompute(companyId, [holiday.date]);
          await tx.delete(holidayExclusions).where(eq(holidayExclusions.id, existing.id));
          await this.audit.record({
            entityType: 'holiday_exclusion',
            entityId: existing.id,
            action: 'delete',
            companyId,
            metadata: { ...about, reason: existing.reason },
          });
        }
        return;
      }
      if (existing === undefined) {
        await this.recompute(companyId, [holiday.date]);
        const created = await this.insertExclusion(tx, companyId, holidayId, reason);
        await this.audit.record({
          entityType: 'holiday_exclusion',
          entityId: created.id,
          action: 'create',
          companyId,
          changes: createdValues({ ...about, reason }),
        });
        return;
      }
      const changes = diffChanges({ reason: existing.reason }, { reason });
      if (hasChanges(changes)) {
        await tx
          .update(holidayExclusions)
          .set({ reason, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(eq(holidayExclusions.id, existing.id));
        await this.audit.record({
          entityType: 'holiday_exclusion',
          entityId: existing.id,
          action: 'update',
          companyId,
          changes,
          metadata: about,
        });
      }
    });
  }

  private async insertExclusion(
    tx: Transaction,
    companyId: string,
    holidayId: string,
    reason: string | null,
  ): Promise<HolidayExclusionRow> {
    const actor = currentUserId();
    const [row] = await tx
      .insert(holidayExclusions)
      .values({ companyId, holidayId, reason, createdBy: actor, updatedBy: actor })
      .returning();
    if (row === undefined) {
      throw new Error('insert into holiday_exclusions returned nothing');
    }
    return row;
  }

  private async create(
    calendar: Calendar,
    rawName: string,
    type: HolidayRow['type'],
    dates: readonly string[],
  ): Promise<HolidayRow[]> {
    const name = rawName.trim();
    return this.open(calendar, async (tx) => {
      await this.requireNoDuplicate(tx, calendar, dates, name);
      const actor = currentUserId();
      const rows = await mapDuplicate(dates, () =>
        tx
          .insert(holidays)
          .values(
            dates.map((date) => ({
              companyId: calendar,
              date,
              name,
              type,
              createdBy: actor,
              updatedBy: actor,
            })),
          )
          .returning(),
      );
      const range =
        dates.length > 1 ? { rangeStart: dates[0], rangeEnd: dates[dates.length - 1] } : null;
      for (const row of rows) {
        await this.audit.record({
          entityType: 'holiday',
          entityId: row.id,
          action: 'create',
          companyId: calendar,
          changes: createdValues(auditedFields(row)),
          metadata: range,
        });
      }
      await this.recompute(calendar, dates);
      return rows.sort((a, b) => a.date.localeCompare(b.date));
    });
  }

  private async update(
    calendar: Calendar,
    id: string,
    patch: GroupHolidayPatch | CompanyHolidayPatch,
  ): Promise<HolidayRow> {
    return this.open(calendar, async (tx) => {
      const before = await this.lock(tx, calendar, id);
      const fields = {
        ...(patch.name === undefined ? {} : { name: patch.name.trim() }),
        ...(patch.date === undefined ? {} : { date: patch.date }),
        ...('type' in patch && patch.type !== undefined ? { type: patch.type } : {}),
      };
      const changes = diffChanges(auditedFields(before), fields);
      if (!hasChanges(changes)) {
        return before;
      }
      const name = fields.name ?? before.name;
      const date = fields.date ?? before.date;
      if (before.archivedAt === null) {
        await this.requireNoDuplicate(tx, calendar, [date], name, id);
      }
      const [after] = await mapDuplicate([date], () =>
        tx
          .update(holidays)
          .set({ ...fields, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(and(eq(holidays.id, id), calendarFilter(calendar)))
          .returning(),
      );
      if (after === undefined) {
        throw notFound();
      }
      await this.audit.record({
        entityType: 'holiday',
        entityId: id,
        action: 'update',
        companyId: calendar,
        changes,
      });
      if (before.archivedAt === null) {
        await this.recompute(calendar, [before.date, after.date]);
      }
      return after;
    });
  }

  private async setArchived(calendar: Calendar, id: string, archive: boolean): Promise<HolidayRow> {
    return this.open(calendar, async (tx) => {
      const before = await this.lock(tx, calendar, id);
      if (archive && before.archivedAt !== null) {
        throw conflictProblem('HOLIDAY_ALREADY_ARCHIVED', 'The holiday is archived.');
      }
      if (!archive && before.archivedAt === null) {
        throw conflictProblem('HOLIDAY_NOT_ARCHIVED', 'The holiday is not archived.');
      }
      if (!archive) {
        await this.requireNoDuplicate(tx, calendar, [before.date], before.name, id);
      }
      const now = new Date();
      const [after] = await mapDuplicate([before.date], () =>
        tx
          .update(holidays)
          .set({ archivedAt: archive ? now : null, updatedAt: now, updatedBy: currentUserId() })
          .where(and(eq(holidays.id, id), calendarFilter(calendar)))
          .returning(),
      );
      if (after === undefined) {
        throw notFound();
      }
      await this.audit.record({
        entityType: 'holiday',
        entityId: id,
        action: archive ? 'archive' : 'restore',
        companyId: calendar,
        changes: diffChanges(before, { archivedAt: after.archivedAt }),
      });
      await this.recompute(calendar, [before.date]);
      return after;
    });
  }

  /**
   * ATT-07: after the commit, recomputes every employee of the affected companies (all active ones
   * for the group calendar) on the changed dates, one range per run of consecutive dates. Dates
   * after today are skipped by the computation.
   */
  private async recompute(calendar: Calendar, dates: readonly string[]): Promise<void> {
    const companyIds =
      calendar === null
        ? (await this.companies.all({ activeOnly: true })).map((company) => company.id)
        : [calendar];
    for (const [from, to] of dateRuns(dates)) {
      for (const companyId of companyIds) {
        await this.jobs.computeRange({
          companyId,
          employeeIds: null,
          from,
          to,
          refreshSchedule: false,
          reason: 'holiday',
        });
        // ATT-13: leave recounts the requests on these dates (LEV-05).
        await this.calendarChanges.changed({ companyId, employeeIds: 'all', from, to });
      }
    }
  }

  /** Group rows in the group context, company rows in the company's tenant context. */
  private open<T>(calendar: Calendar, fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return calendar === null ? this.db.withGroupScope(fn) : this.db.withTenant(calendar, fn);
  }

  private async lock(tx: Transaction, calendar: Calendar, id: string): Promise<HolidayRow> {
    const [row] = await tx
      .select()
      .from(holidays)
      .where(and(eq(holidays.id, id), calendarFilter(calendar)))
      .for('update');
    if (row === undefined) {
      throw notFound();
    }
    return row;
  }

  /** `422 HOLIDAY_DUPLICATE` when an active row of the calendar has this name on any of the dates. */
  private async requireNoDuplicate(
    tx: Transaction,
    calendar: Calendar,
    dates: readonly string[],
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const clashes = await tx
      .select({ date: holidays.date })
      .from(holidays)
      .where(
        and(
          calendarFilter(calendar),
          inArray(holidays.date, [...dates]),
          isNull(holidays.archivedAt),
          sql`lower(${holidays.name}) = lower(${name})`,
          exceptId === undefined ? undefined : ne(holidays.id, exceptId),
        ),
      );
    if (clashes.length > 0) {
      throw holidayDuplicate(clashes.map((row) => row.date));
    }
  }
}

/** Distinct dates grouped into runs of consecutive days: `[from, to]` pairs. */
export function dateRuns(dates: readonly string[]): [string, string][] {
  const sorted = [...new Set(dates)].sort();
  const runs: [string, string][] = [];
  for (const date of sorted) {
    const last = runs.at(-1);
    if (last !== undefined && addDays(last[1], 1) === date) {
      last[1] = date;
    } else {
      runs.push([date, date]);
    }
  }
  return runs;
}

function calendarFilter(calendar: Calendar): SQL {
  return calendar === null ? isNull(holidays.companyId) : eq(holidays.companyId, calendar);
}

function auditedFields(row: HolidayRow) {
  return { date: row.date, name: row.name, type: row.type };
}

/** Maps a race on the unique index to the same `HOLIDAY_DUPLICATE` as the explicit check. */
async function mapDuplicate(
  dates: readonly string[],
  write: () => Promise<HolidayRow[]>,
): Promise<HolidayRow[]> {
  try {
    return await write();
  } catch (error) {
    if (uniqueViolationConstraint(error) === UNIQUE_NAME_PER_DATE) {
      throw holidayDuplicate(dates);
    }
    throw error;
  }
}

function notFound() {
  return notFoundProblem('The holiday does not exist.');
}

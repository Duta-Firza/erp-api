import { Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { holidayExclusions, holidays } from '../../db/schema';
import { yearBounds } from '../time/local-time';
import { type CalendarEntry, firstObserved, mergeCalendar } from './holiday-rules';

/**
 * The calendar resolver (ATT-01): a company's effective holidays, shared by clock events (ATT-04),
 * the daily status (ATT-07) and leave counting (LEV-04), so they all apply the same rule. Holidays
 * apply by local date: callers pass the date in the employee's attendance timezone. Reads run in
 * the company's tenant context (joining the caller's transaction): company rows through
 * `tenant_isolation`, group rows through `shared_read`.
 */
@Injectable()
export class HolidayCalendar {
  constructor(private readonly db: DbContext) {}

  /** Every entry between two dates (both included), archived rows left out unless asked. */
  async entriesBetween(
    companyId: string,
    from: string,
    to: string,
    options: { includeArchivedCompanyRows?: boolean } = {},
  ): Promise<CalendarEntry[]> {
    return this.db.withTenant(companyId, async (tx) => {
      const rows = await tx
        .select({
          id: holidays.id,
          companyId: holidays.companyId,
          date: holidays.date,
          name: holidays.name,
          type: holidays.type,
          archivedAt: holidays.archivedAt,
        })
        .from(holidays)
        .where(
          and(
            or(isNull(holidays.companyId), eq(holidays.companyId, companyId)),
            gte(holidays.date, from),
            lte(holidays.date, to),
            options.includeArchivedCompanyRows === true ? undefined : isNull(holidays.archivedAt),
          ),
        );
      const groupIds = rows.filter((row) => row.companyId === null).map((row) => row.id);
      const exclusions =
        groupIds.length === 0
          ? []
          : await tx
              .select({ holidayId: holidayExclusions.holidayId, reason: holidayExclusions.reason })
              .from(holidayExclusions)
              .where(
                and(
                  eq(holidayExclusions.companyId, companyId),
                  inArray(holidayExclusions.holidayId, groupIds),
                ),
              );
      return mergeCalendar(
        rows,
        new Map(exclusions.map((row) => [row.holidayId, row.reason])),
        options,
      );
    });
  }

  /** The effective calendar of one year (`GET /holidays`). */
  async yearView(
    companyId: string,
    year: number,
    options: { includeArchivedCompanyRows?: boolean } = {},
  ): Promise<CalendarEntry[]> {
    const { from, to } = yearBounds(year);
    return this.entriesBetween(companyId, from, to, options);
  }

  /** The observed holidays between two dates (both included). */
  async observedBetween(companyId: string, from: string, to: string): Promise<CalendarEntry[]> {
    return (await this.entriesBetween(companyId, from, to)).filter((entry) => entry.observed);
  }

  /** The observed holiday on a local date (group holidays first), or `null`. */
  async isObservedHoliday(companyId: string, date: string): Promise<CalendarEntry | null> {
    return firstObserved(await this.entriesBetween(companyId, date, date), date);
  }
}

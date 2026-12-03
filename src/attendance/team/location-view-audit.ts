import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { currentUserId } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { AuditService } from '../../platform/audit/audit.service';
import { REDIS } from '../../redis/redis.module';
import { AttendanceTimezone } from '../time/attendance-timezone';

/** Where another person's coordinates were shown (ATT-09); the events report has its own entry. */
export type LocationView = 'day' | 'map';

const DAY_SECONDS = 24 * 3_600;

/**
 * The location access audit (ATT-09): `attendance_location · view` when a viewer sees another
 * person's clock-event coordinates (a day detail, the team map, the events report). It records the
 * subject employees and the date, never coordinates, at most once per viewer, subject and date per
 * day: a Redis key that expires after a day. The entry joins the request's tenant transaction, and
 * the keys are written only once that transaction has committed (`DbContext.afterCommit`), so a
 * rolled-back request never hides a later view. Two concurrent first views may both be audited;
 * without Redis every view is.
 */
@Injectable()
export class LocationViewAudit {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly timezone: AttendanceTimezone,
  ) {}

  async record(
    companyId: string,
    subjectIds: readonly string[],
    date: string,
    view: LocationView,
  ): Promise<void> {
    const viewer = currentUserId();
    if (viewer === null) {
      return;
    }
    const keyOf = (subject: string) => dedupKey(`${viewer}:${subject}:${date}`);
    const fresh: string[] = [];
    for (const subject of new Set(subjectIds)) {
      if (!(await this.seen(keyOf(subject)))) {
        fresh.push(subject);
      }
    }
    if (fresh.length === 0) {
      return;
    }
    await this.audit.record({
      entityType: 'attendance_location',
      entityId: fresh.length === 1 ? (fresh[0] ?? null) : null,
      action: 'view',
      companyId,
      metadata: { view, date, employeeIds: fresh },
    });
    await this.rememberAfterCommit(fresh.map(keyOf));
  }

  /**
   * The events report (ATT-10) shows coordinates of many people: one entry per viewer and day (the
   * company's date), listing the people of the first page seen that day and the period.
   */
  async recordReport(
    companyId: string,
    subjectIds: readonly string[],
    period: { readonly from: string; readonly to: string },
  ): Promise<void> {
    const viewer = currentUserId();
    if (viewer === null || subjectIds.length === 0) {
      return;
    }
    const today = await this.timezone.companyToday(companyId);
    const key = dedupKey(`${viewer}:report:${companyId}:${today}`);
    if (await this.seen(key)) {
      return;
    }
    await this.audit.record({
      entityType: 'attendance_location',
      entityId: null,
      action: 'view',
      companyId,
      metadata: {
        view: 'report',
        date: today,
        from: period.from,
        to: period.to,
        employeeIds: [...new Set(subjectIds)],
      },
    });
    await this.rememberAfterCommit([key]);
  }

  /** Whether the view was already audited today; without Redis it counts as not seen. */
  private async seen(key: string): Promise<boolean> {
    try {
      return (await this.redis.exists(key)) === 1;
    } catch {
      return false;
    }
  }

  /**
   * Writes the dedup keys once the audit entry has committed; a rollback drops them. A failure is
   * logged by `afterCommit` and only means a later duplicate entry.
   */
  private async rememberAfterCommit(keys: readonly string[]): Promise<void> {
    await this.db.afterCommit(async () => {
      const pipeline = this.redis.pipeline();
      for (const key of keys) {
        pipeline.set(key, '1', 'EX', DAY_SECONDS);
      }
      const failed = (await pipeline.exec())?.find(([error]) => error !== null);
      if (failed?.[0]) {
        throw failed[0];
      }
    });
  }
}

/** The Redis key of one deduplicated view. */
export function dedupKey(suffix: string): string {
  return `erp:attendance:location-view:${suffix}`;
}

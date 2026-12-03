import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { currentUserId } from '../../common/context/request-context';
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
 * day (a Redis key that expires after a day). Without Redis it audits every view. It joins the
 * request's tenant transaction.
 */
@Injectable()
export class LocationViewAudit {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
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
    const fresh: string[] = [];
    for (const subject of new Set(subjectIds)) {
      if (await this.firstToday(`${viewer}:${subject}:${date}`)) {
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
    if (!(await this.firstToday(`${viewer}:report:${companyId}:${today}`))) {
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
  }

  /** Claims a dedup key for a day; without Redis every view counts as the first. */
  private async firstToday(key: string): Promise<boolean> {
    try {
      const set = await this.redis.set(
        `erp:attendance:location-view:${key}`,
        '1',
        'EX',
        DAY_SECONDS,
        'NX',
      );
      return set === 'OK';
    } catch {
      return true;
    }
  }
}

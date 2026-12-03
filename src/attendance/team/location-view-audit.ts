import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { currentUserId } from '../../common/context/request-context';
import { AuditService } from '../../platform/audit/audit.service';
import { REDIS } from '../../redis/redis.module';

/** Where another person's coordinates were shown (ATT-09, ATT-10). */
export type LocationView = 'day' | 'map' | 'report';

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
      try {
        const set = await this.redis.set(
          `erp:attendance:location-view:${viewer}:${subject}:${date}`,
          '1',
          'EX',
          DAY_SECONDS,
          'NX',
        );
        if (set === 'OK') {
          fresh.push(subject);
        }
      } catch {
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
}

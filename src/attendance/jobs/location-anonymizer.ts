import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { attendanceEvents } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendancePolicyService } from '../policy/attendance-policy.service';
import { localHourOf } from '../time/local-time';
import { ANONYMIZE_LOCAL_HOUR } from './attendance.queue';

/** Rows anonymized per transaction. */
export const ANONYMIZE_BATCH_SIZE = 500;

const DAY_MS = 24 * 3_600_000;

/**
 * The retention of location data (ATT-03, ATT-04): clock events older than the company's
 * `locationRetentionDays` lose their coordinates, accuracy, distance, device and address. The
 * attendance day, `within_location` and the nearest location stay. `erp_app` may update only those
 * columns. One tenant transaction per batch, and one `attendance_policy · anonymize` audit entry
 * per company and run that changed something, so a second run changes nothing.
 */
@Injectable()
export class LocationAnonymizer {
  private readonly logger = new Logger(LocationAnonymizer.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
    private readonly policies: AttendancePolicyService,
  ) {}

  /** The companies whose local hour is 02 at `now` (the hourly run handles them). */
  async dueCompanies(now: Date): Promise<string[]> {
    return (await this.companies.all({ activeOnly: false }))
      .filter((company) => localHourOf(company.defaultTimezone, now) === ANONYMIZE_LOCAL_HOUR)
      .map((company) => company.id);
  }

  /** Anonymizes one company's expired events; returns how many changed. */
  async anonymizeCompany(companyId: string, now: Date = new Date()): Promise<number> {
    const { locationRetentionDays } = await this.policies.policyOf(companyId);
    const cutoff = new Date(now.getTime() - locationRetentionDays * DAY_MS);
    let total = 0;
    for (;;) {
      const changed = await this.db.withTenant(companyId, async (tx) => {
        const batch = await tx
          .select({ id: attendanceEvents.id })
          .from(attendanceEvents)
          .where(
            and(
              eq(attendanceEvents.companyId, companyId),
              isNull(attendanceEvents.anonymizedAt),
              lt(attendanceEvents.occurredAt, cutoff),
            ),
          )
          .orderBy(asc(attendanceEvents.occurredAt))
          .limit(ANONYMIZE_BATCH_SIZE);
        if (batch.length === 0) {
          return 0;
        }
        const updated = await tx
          .update(attendanceEvents)
          .set({
            latitude: null,
            longitude: null,
            accuracyM: null,
            distanceM: null,
            device: null,
            address: null,
            addressResolvedAt: null,
            anonymizedAt: now,
          })
          .where(
            and(
              eq(attendanceEvents.companyId, companyId),
              inArray(
                attendanceEvents.id,
                batch.map((row) => row.id),
              ),
            ),
          )
          .returning({ id: attendanceEvents.id });
        return updated.length;
      });
      total += changed;
      if (changed < ANONYMIZE_BATCH_SIZE) {
        break;
      }
    }
    if (total > 0) {
      await this.db.withTenant(companyId, () =>
        this.audit.record({
          entityType: 'attendance_policy',
          entityId: companyId,
          action: 'anonymize',
          companyId,
          metadata: { count: total, locationRetentionDays, before: cutoff.toISOString() },
        }),
      );
      this.logger.log(`Anonymized ${total} clock events of company ${companyId}`);
    }
    return total;
  }
}

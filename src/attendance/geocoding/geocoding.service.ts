import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, eq, gte, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { attendanceEvents, geocodeCache } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { localHourOf } from '../time/local-time';
import { geocodeKey } from './address-format';
import { REVERSE_GEOCODER, type ReverseGeocoder } from './reverse-geocoder';

const DAY_MS = 24 * 3_600_000;
/** Cached places are reused for 90 days, then deleted (ATT-05). */
export const CACHE_DAYS = 90;
/** The daily sweep re-queues unresolved events of the last 7 days. */
export const SWEEP_DAYS = 7;
/** The local hour of the daily sweep. */
export const SWEEP_LOCAL_HOUR = 3;

/** The event of a geocoding job is not visible yet: BullMQ retries the job. */
export class GeocodeNotReadyError extends Error {
  constructor(eventId: string) {
    super(`Clock event ${eventId} is not visible yet`);
    this.name = 'GeocodeNotReadyError';
  }
}

export type FillOutcome = 'filled' | 'skipped';

export interface SweepResult {
  readonly filled: number;
  readonly failed: number;
  readonly requeued: number;
  readonly cachePurged: number;
}

/**
 * Reverse geocoding (ATT-05): addresses of clock events outside every work location, and address
 * suggestions for the work location form, through the configured `ReverseGeocoder` and the
 * company's `geocode_cache`. Address fills are not audited one by one (the audit log never holds
 * location data); the daily sweep audits the counts. Every read and write runs in the company's
 * tenant context.
 */
@Injectable()
export class GeocodingService {
  private readonly logger = new Logger(GeocodingService.name);

  constructor(
    private readonly db: DbContext,
    @Inject(REVERSE_GEOCODER) private readonly geocoder: ReverseGeocoder,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
    private readonly jobs: AttendanceJobs,
  ) {}

  /** Whether a provider is configured (not `none`). */
  get available(): boolean {
    return this.geocoder.provider !== 'none';
  }

  /**
   * The address of a point for the company: the cached one (under 90 days old), else the provider's,
   * which is then cached. Throws `GeocodingUnavailableError` without a provider and `GeocoderError`
   * when the provider fails.
   */
  async addressFor(
    companyId: string,
    latitude: number,
    longitude: number,
    now: Date = new Date(),
  ): Promise<string | null> {
    const { latKey, lngKey } = geocodeKey(latitude, longitude);
    const [cached] = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({ address: geocodeCache.address })
        .from(geocodeCache)
        .where(
          and(
            eq(geocodeCache.companyId, companyId),
            eq(geocodeCache.latKey, latKey),
            eq(geocodeCache.lngKey, lngKey),
            gte(geocodeCache.resolvedAt, new Date(now.getTime() - CACHE_DAYS * DAY_MS)),
          ),
        ),
    );
    if (cached !== undefined) {
      return cached.address;
    }
    const address = await this.geocoder.reverse(latKey, lngKey);
    await this.db.withTenant(companyId, (tx) =>
      tx
        .insert(geocodeCache)
        .values({
          companyId,
          latKey,
          lngKey,
          address,
          provider: this.geocoder.provider,
          resolvedAt: now,
        })
        .onConflictDoUpdate({
          target: [geocodeCache.companyId, geocodeCache.latKey, geocodeCache.lngKey],
          set: { address, provider: this.geocoder.provider, resolvedAt: now },
        }),
    );
    return address;
  }

  /**
   * Fills one clock event's address (the `attendance.geocode` job). Skipped without a provider,
   * without coordinates (none, or anonymized), within a work location, or already filled.
   */
  async fillEvent(
    companyId: string,
    eventId: string,
    now: Date = new Date(),
  ): Promise<FillOutcome> {
    const [event] = await this.db.withTenant(companyId, (tx) =>
      tx
        .select({
          latitude: attendanceEvents.latitude,
          longitude: attendanceEvents.longitude,
          withinLocation: attendanceEvents.withinLocation,
          address: attendanceEvents.address,
          anonymizedAt: attendanceEvents.anonymizedAt,
        })
        .from(attendanceEvents)
        .where(and(eq(attendanceEvents.companyId, companyId), eq(attendanceEvents.id, eventId))),
    );
    if (event === undefined) {
      throw new GeocodeNotReadyError(eventId);
    }
    if (
      !this.available ||
      event.latitude === null ||
      event.longitude === null ||
      event.withinLocation === true ||
      event.address !== null ||
      event.anonymizedAt !== null
    ) {
      return 'skipped';
    }
    const address = await this.addressFor(companyId, event.latitude, event.longitude, now);
    if (address === null) {
      return 'skipped';
    }
    // The anonymization job may have run meanwhile: never write an address without coordinates.
    await this.db.withTenant(companyId, (tx) =>
      tx
        .update(attendanceEvents)
        .set({ address, addressResolvedAt: now })
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            eq(attendanceEvents.id, eventId),
            isNull(attendanceEvents.anonymizedAt),
            isNotNull(attendanceEvents.latitude),
          ),
        ),
    );
    return 'filled';
  }

  /** The companies whose local hour is 03 at `now` (the hourly run of the daily sweep handles them). */
  async dueCompanies(now: Date): Promise<string[]> {
    return (await this.companies.all({ activeOnly: false }))
      .filter((company) => localHourOf(company.defaultTimezone, now) === SWEEP_LOCAL_HOUR)
      .map((company) => company.id);
  }

  /**
   * The daily sweep of one company (ATT-05): re-queue unresolved events of the last 7 days (when a
   * provider is configured), delete cache rows older than 90 days, and write one
   * `attendance_event · geocode` audit entry with the counts when there is anything to report.
   */
  async sweep(companyId: string, now: Date = new Date()): Promise<SweepResult> {
    const since = new Date(now.getTime() - SWEEP_DAYS * DAY_MS);
    return this.db.withTenant(companyId, async (tx) => {
      const purged = await tx
        .delete(geocodeCache)
        .where(
          and(
            eq(geocodeCache.companyId, companyId),
            lt(geocodeCache.resolvedAt, new Date(now.getTime() - CACHE_DAYS * DAY_MS)),
          ),
        )
        .returning({ id: geocodeCache.id });
      const unresolved = await tx
        .select({ id: attendanceEvents.id })
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            gte(attendanceEvents.occurredAt, since),
            isNotNull(attendanceEvents.latitude),
            or(isNull(attendanceEvents.withinLocation), eq(attendanceEvents.withinLocation, false)),
            isNull(attendanceEvents.address),
            isNull(attendanceEvents.anonymizedAt),
          ),
        );
      const [filledRow] = await tx
        .select({ value: count() })
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.companyId, companyId),
            gte(attendanceEvents.addressResolvedAt, new Date(now.getTime() - DAY_MS)),
          ),
        );
      let requeued = 0;
      if (this.available) {
        for (const event of unresolved) {
          await this.jobs.geocode({ companyId, eventId: event.id });
          requeued += 1;
        }
      }
      const result = {
        filled: filledRow?.value ?? 0,
        failed: unresolved.length,
        requeued,
        cachePurged: purged.length,
      };
      if (result.filled + result.failed + result.cachePurged > 0) {
        await this.audit.record({
          entityType: 'attendance_event',
          entityId: null,
          action: 'geocode',
          companyId,
          metadata: { ...result, provider: this.geocoder.provider },
        });
        this.logger.log(
          `Geocoding sweep of company ${companyId}: ${result.filled} filled, ${result.failed} ` +
            `unresolved, ${result.requeued} re-queued, ${result.cachePurged} cache rows purged`,
        );
      }
      return result;
    });
  }
}

import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type AttendancePolicyRow,
  attendancePolicies,
  type LocationMode,
  type WorkArrangement,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { AttendanceJobs } from '../jobs/attendance-jobs';
import { addDays, earlierDate, laterDate, localDateOf } from '../time/local-time';
import {
  type AttendancePolicy,
  normalizeArrangements,
  POLICY_DEFAULTS,
  requireAvailableLocationMode,
} from './policy-rules';

export interface AttendancePolicyPatch {
  readonly requireLocation?: boolean | undefined;
  readonly locationMode?: LocationMode | 'enforce' | undefined;
  readonly flaggedArrangements?: readonly WorkArrangement[] | undefined;
  readonly noteRequiredWhenFlagged?: boolean | undefined;
  readonly accuracyThresholdM?: number | undefined;
  readonly clockInEarlyMinutes?: number | null | undefined;
  readonly maxShiftHours?: number | undefined;
  readonly allowOffline?: boolean | undefined;
  readonly offlineMaxAgeHours?: number | undefined;
  readonly locationRetentionDays?: number | undefined;
  readonly clockOutReminderMinutes?: number | null | undefined;
  readonly attendanceStartDate?: string | undefined;
  readonly correctionWindowDays?: number | undefined;
  readonly correctionMonthlyLimit?: number | null | undefined;
}

/** How far back moving `attendance_start_date` recomputes days (ATT-07). */
export const START_DATE_RECOMPUTE_DAYS = 93;

/** The policy and when it was last changed (`null` for the defaults of a missing row). */
export interface AttendancePolicyView {
  readonly policy: AttendancePolicy;
  readonly updatedAt: Date | null;
}

/**
 * The attendance policy (ATT-03): one row per company, created with the company and backfilled for
 * existing ones; `get` falls back to the defaults (and the company's local creation date as the
 * ATT-07 start date) when the row is missing. Changes apply to clock
 * events received after them; stored events are never re-flagged. Runs in the company's tenant
 * context, joining the request's transaction.
 */
@Injectable()
export class AttendancePolicyService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
    private readonly jobs: AttendanceJobs,
  ) {}

  async get(companyId: string): Promise<AttendancePolicyView> {
    return this.db.withTenant(companyId, async (tx) => {
      const row = await this.row(tx, companyId);
      return row === undefined
        ? {
            policy: {
              ...POLICY_DEFAULTS,
              attendanceStartDate: await this.creationDate(companyId),
            },
            updatedAt: null,
          }
        : { policy: toPolicy(row), updatedAt: row.updatedAt };
    });
  }

  /** The company's local creation date: its default `attendance_start_date` (ATT-07). */
  private async creationDate(companyId: string): Promise<string> {
    const company = await this.companies.require(companyId);
    return localDateOf(company.defaultTimezone, company.createdAt);
  }

  /** The policy fields only, for clock events (ATT-04). */
  async policyOf(companyId: string): Promise<AttendancePolicy> {
    return (await this.get(companyId)).policy;
  }

  /**
   * Updates the given fields, validated by the request schema, audited with a diff. `enforce`
   * answers `422 LOCATION_MODE_NOT_AVAILABLE`. A missing row is created with the defaults first.
   */
  async update(companyId: string, patch: AttendancePolicyPatch): Promise<AttendancePolicyView> {
    requireAvailableLocationMode(patch.locationMode);
    return this.db.withTenant(companyId, async (tx) => {
      const company = await this.companies.require(companyId);
      const today = localDateOf(company.defaultTimezone, new Date());
      if (patch.attendanceStartDate !== undefined && patch.attendanceStartDate > today) {
        throw fieldProblem(
          'ATTENDANCE_START_DATE_INVALID',
          'attendanceStartDate',
          'The attendance start date cannot be in the future.',
        );
      }
      let before = await this.row(tx, companyId, true);
      if (before === undefined) {
        await this.createDefault(companyId);
        before = await this.row(tx, companyId, true);
        if (before === undefined) {
          throw new Error('attendance_policies row vanished inside its transaction');
        }
      }
      const fields: Partial<AttendancePolicy> = {
        ...(patch.requireLocation === undefined ? {} : { requireLocation: patch.requireLocation }),
        ...(patch.locationMode === undefined || patch.locationMode === 'enforce'
          ? {}
          : { locationMode: patch.locationMode }),
        ...(patch.flaggedArrangements === undefined
          ? {}
          : { flaggedArrangements: normalizeArrangements(patch.flaggedArrangements) }),
        ...(patch.noteRequiredWhenFlagged === undefined
          ? {}
          : { noteRequiredWhenFlagged: patch.noteRequiredWhenFlagged }),
        ...(patch.accuracyThresholdM === undefined
          ? {}
          : { accuracyThresholdM: patch.accuracyThresholdM }),
        ...(patch.clockInEarlyMinutes === undefined
          ? {}
          : { clockInEarlyMinutes: patch.clockInEarlyMinutes }),
        ...(patch.maxShiftHours === undefined ? {} : { maxShiftHours: patch.maxShiftHours }),
        ...(patch.allowOffline === undefined ? {} : { allowOffline: patch.allowOffline }),
        ...(patch.offlineMaxAgeHours === undefined
          ? {}
          : { offlineMaxAgeHours: patch.offlineMaxAgeHours }),
        ...(patch.locationRetentionDays === undefined
          ? {}
          : { locationRetentionDays: patch.locationRetentionDays }),
        ...(patch.clockOutReminderMinutes === undefined
          ? {}
          : { clockOutReminderMinutes: patch.clockOutReminderMinutes }),
        ...(patch.attendanceStartDate === undefined
          ? {}
          : { attendanceStartDate: patch.attendanceStartDate }),
        ...(patch.correctionWindowDays === undefined
          ? {}
          : { correctionWindowDays: patch.correctionWindowDays }),
        ...(patch.correctionMonthlyLimit === undefined
          ? {}
          : { correctionMonthlyLimit: patch.correctionMonthlyLimit }),
      };
      const changes = diffChanges({ ...toPolicy(before) }, fields);
      if (!hasChanges(changes)) {
        return { policy: toPolicy(before), updatedAt: before.updatedAt };
      }
      const { flaggedArrangements, ...rest } = fields;
      const [after] = await tx
        .update(attendancePolicies)
        .set({
          ...rest,
          ...(flaggedArrangements === undefined
            ? {}
            : { flaggedArrangements: [...flaggedArrangements] }),
          updatedAt: new Date(),
          updatedBy: currentUserId(),
        })
        .where(eq(attendancePolicies.companyId, companyId))
        .returning();
      if (after === undefined) {
        throw new Error('attendance_policies row vanished inside its transaction');
      }
      await this.audit.record({
        entityType: 'attendance_policy',
        entityId: companyId,
        action: 'update',
        companyId,
        changes,
      });
      if (after.attendanceStartDate !== before.attendanceStartDate) {
        // ATT-07: days between the old and the new start date change, at most 93 days back.
        const earlier = earlierDate(after.attendanceStartDate, before.attendanceStartDate);
        const later = laterDate(after.attendanceStartDate, before.attendanceStartDate);
        const from = laterDate(earlier, addDays(today, -START_DATE_RECOMPUTE_DAYS));
        const to = addDays(later, -1);
        if (from <= to) {
          await this.jobs.computeRange({
            companyId,
            employeeIds: null,
            from,
            to,
            refreshSchedule: false,
            reason: 'start_date',
          });
        }
      }
      return { policy: toPolicy(after), updatedAt: after.updatedAt };
    });
  }

  /**
   * Creates the company's policy row with the defaults (ATT-03), audited as
   * `attendance_policy · create`. Does nothing when the row exists. Runs in the company's tenant
   * transaction (company creation, ORG-02).
   */
  async createDefault(companyId: string): Promise<void> {
    await this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .insert(attendancePolicies)
        .values({
          companyId,
          ...POLICY_DEFAULTS,
          flaggedArrangements: [...POLICY_DEFAULTS.flaggedArrangements],
          attendanceStartDate: await this.creationDate(companyId),
        })
        .onConflictDoNothing()
        .returning();
      if (row !== undefined) {
        await this.audit.record({
          entityType: 'attendance_policy',
          entityId: companyId,
          action: 'create',
          companyId,
          changes: createdValues({ ...toPolicy(row) }),
        });
      }
    });
  }

  private async row(
    tx: Transaction,
    companyId: string,
    forUpdate = false,
  ): Promise<AttendancePolicyRow | undefined> {
    const query = tx
      .select()
      .from(attendancePolicies)
      .where(eq(attendancePolicies.companyId, companyId));
    const [row] = forUpdate ? await query.for('update') : await query;
    return row;
  }
}

function toPolicy(row: AttendancePolicyRow): AttendancePolicy {
  return {
    requireLocation: row.requireLocation,
    locationMode: row.locationMode,
    flaggedArrangements: normalizeArrangements(row.flaggedArrangements),
    noteRequiredWhenFlagged: row.noteRequiredWhenFlagged,
    accuracyThresholdM: row.accuracyThresholdM,
    clockInEarlyMinutes: row.clockInEarlyMinutes,
    maxShiftHours: row.maxShiftHours,
    allowOffline: row.allowOffline,
    offlineMaxAgeHours: row.offlineMaxAgeHours,
    locationRetentionDays: row.locationRetentionDays,
    clockOutReminderMinutes: row.clockOutReminderMinutes,
    attendanceStartDate: row.attendanceStartDate,
    correctionWindowDays: row.correctionWindowDays,
    correctionMonthlyLimit: row.correctionMonthlyLimit,
  };
}

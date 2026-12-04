import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { addDays, localDateOf } from '../../attendance/time/local-time';
import { currentUserId } from '../../common/context/request-context';
import { conflictProblem, fieldProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import { type LeaveSettingsRow, type LeaveYearBasis, leaveSettings } from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { LeaveFacts } from '../leave-facts';

export type LeaveSettingsPatch = {
  readonly leaveYearBasis?: LeaveYearBasis | undefined;
  readonly leaveStartDate?: string | undefined;
  readonly expiryWarningDays?: number | undefined;
  readonly cancellationWindowDays?: number | undefined;
};

/** The company's leave settings (LEV-02), in the current tenant transaction. */
@Injectable()
export class LeaveSettingsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
    private readonly facts: LeaveFacts,
  ) {}

  /** The row, or the defaults when it is missing (`GET` falls back, LEV-02). */
  async of(companyId: string): Promise<LeaveSettingsRow> {
    return this.db.withTenant(companyId, async (tx) => {
      const [row] = await tx
        .select()
        .from(leaveSettings)
        .where(eq(leaveSettings.companyId, companyId));
      if (row !== undefined) {
        return row;
      }
      const company = await this.companies.require(companyId);
      const now = new Date();
      return {
        companyId,
        leaveYearBasis: 'calendar',
        leaveStartDate: localDateOf(company.defaultTimezone, company.createdAt),
        expiryWarningDays: 30,
        cancellationWindowDays: 30,
        createdAt: now,
        updatedAt: now,
        updatedBy: null,
      };
    });
  }

  async view(companyId: string) {
    const row = await this.of(companyId);
    return {
      leaveYearBasis: row.leaveYearBasis,
      leaveStartDate: row.leaveStartDate,
      expiryWarningDays: row.expiryWarningDays,
      cancellationWindowDays: row.cancellationWindowDays,
      basisLocked: await this.facts.hasLedger(companyId),
      startDateLocked: await this.facts.hasGrants(companyId),
      openingBalanceRecorded: await this.facts.hasOpeningBalance(companyId),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async update(companyId: string, patch: LeaveSettingsPatch) {
    const before = await this.of(companyId);
    if (
      patch.leaveYearBasis !== undefined &&
      patch.leaveYearBasis !== before.leaveYearBasis &&
      (await this.facts.hasLedger(companyId))
    ) {
      throw conflictProblem(
        'LEAVE_YEAR_BASIS_LOCKED',
        'The leave year cannot change once balance entries exist.',
      );
    }
    if (patch.leaveStartDate !== undefined && patch.leaveStartDate !== before.leaveStartDate) {
      if (await this.facts.hasGrants(companyId)) {
        throw conflictProblem(
          'LEAVE_START_DATE_LOCKED',
          'The start date cannot change once grants or opening balances exist.',
        );
      }
      const company = await this.companies.require(companyId);
      const today = localDateOf(company.defaultTimezone, new Date());
      if (
        patch.leaveStartDate < addDays(today, -366) ||
        patch.leaveStartDate > addDays(today, 366)
      ) {
        throw fieldProblem(
          'LEAVE_START_DATE_INVALID',
          'leaveStartDate',
          'The start date must be within a year of today.',
        );
      }
    }
    const fields = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    ) as LeaveSettingsPatch;
    const changes = diffChanges(before, fields);
    if (hasChanges(changes)) {
      const tx = this.db.requireTransaction();
      await tx
        .insert(leaveSettings)
        .values({
          companyId,
          leaveYearBasis: fields.leaveYearBasis ?? before.leaveYearBasis,
          leaveStartDate: fields.leaveStartDate ?? before.leaveStartDate,
          expiryWarningDays: fields.expiryWarningDays ?? before.expiryWarningDays,
          cancellationWindowDays: fields.cancellationWindowDays ?? before.cancellationWindowDays,
          updatedBy: currentUserId(),
        })
        .onConflictDoUpdate({
          target: leaveSettings.companyId,
          set: { ...fields, updatedAt: new Date(), updatedBy: currentUserId() },
        });
      await this.audit.record({
        entityType: 'leave_settings',
        entityId: companyId,
        action: 'update',
        changes,
      });
    }
    return this.view(companyId);
  }
}

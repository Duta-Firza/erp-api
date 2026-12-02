import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type CompanySettingsRow,
  companySettings,
  type IsoWeekday,
  type Locale,
  type Timezone,
} from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { CompaniesService } from '../companies/companies.service';
import { GroupSettingsService } from '../group-settings/group-settings.service';
import { createDefaultCompanySettings } from './default-settings';
import { normalizeWorkWeek } from './work-week';

export interface CompanySettingsView {
  readonly workWeek: IsoWeekday[];
  readonly timezone: Timezone;
  readonly defaultLocale: Locale;
}

export interface CompanySettingsPatch {
  readonly workWeek?: readonly IsoWeekday[] | undefined;
  readonly timezone?: Timezone | undefined;
  readonly defaultLocale?: Locale | undefined;
}

/**
 * Company settings (ORG-07): the work week and default locale on `company_settings`, and the
 * timezone on `companies.default_timezone` (one source of truth). Every method runs in the
 * company's tenant context, joining the request's tenant transaction.
 */
@Injectable()
export class CompanySettingsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly companies: CompaniesService,
    private readonly groupSettings: GroupSettingsService,
  ) {}

  async get(companyId: string): Promise<CompanySettingsView> {
    return this.db.withTenant(companyId, async (tx) => {
      const company = await this.companies.require(companyId);
      const row = await this.row(tx, companyId);
      return {
        workWeek: row?.workWeek ?? [1, 2, 3, 4, 5],
        timezone: company.defaultTimezone,
        defaultLocale: row?.defaultLocale ?? (await this.groupSettings.get()).defaultLocale,
      };
    });
  }

  /** The locale of accounts created later in the company (PPL-01). */
  async defaultLocale(companyId: string): Promise<Locale> {
    return (await this.get(companyId)).defaultLocale;
  }

  /** The company's work week (ATT-02 and LEV-04 use it). */
  async workWeek(companyId: string): Promise<IsoWeekday[]> {
    return (await this.get(companyId)).workWeek;
  }

  /**
   * Updates the given fields in one transaction. A timezone change is audited as
   * `company · update` on `defaultTimezone`; the rest as `company_settings · update`.
   */
  async update(companyId: string, patch: CompanySettingsPatch): Promise<CompanySettingsView> {
    const workWeek = patch.workWeek === undefined ? undefined : normalizeWorkWeek(patch.workWeek);
    return this.db.withTenant(companyId, async (tx) => {
      await this.companies.require(companyId);
      if (patch.timezone !== undefined) {
        await this.companies.update(companyId, { defaultTimezone: patch.timezone });
      }
      let before = await this.row(tx, companyId, true);
      if (before === undefined) {
        const locale = (await this.groupSettings.get()).defaultLocale;
        before = await createDefaultCompanySettings(tx, this.audit, companyId, locale);
        if (before === undefined) {
          throw new Error('company_settings row vanished inside its transaction');
        }
      }
      const after = {
        ...(workWeek === undefined ? {} : { workWeek }),
        ...(patch.defaultLocale === undefined ? {} : { defaultLocale: patch.defaultLocale }),
      };
      const changes = diffChanges(
        { workWeek: before.workWeek, defaultLocale: before.defaultLocale },
        after,
      );
      if (hasChanges(changes)) {
        await tx
          .update(companySettings)
          .set({ ...after, updatedAt: new Date(), updatedBy: currentUserId() })
          .where(eq(companySettings.companyId, companyId));
        await this.audit.record({
          entityType: 'company_settings',
          entityId: companyId,
          action: 'update',
          companyId,
          changes,
        });
      }
      return this.get(companyId);
    });
  }

  private async row(
    tx: Transaction,
    companyId: string,
    forUpdate = false,
  ): Promise<CompanySettingsRow | undefined> {
    const query = tx.select().from(companySettings).where(eq(companySettings.companyId, companyId));
    const [row] = forUpdate ? await query.for('update') : await query;
    return row;
  }
}

import type { Transaction } from '../../db/db-context';
import {
  type CompanySettingsRow,
  companySettings,
  DEFAULT_WORK_WEEK,
  type Locale,
} from '../../db/schema';
import type { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';

/**
 * Creates the company's settings row with the defaults (ORG-07: Monday to Friday and the given
 * locale, normally the group default) and audits `company_settings · create`. Runs in the company's
 * tenant transaction. Returns `undefined` when the row exists already.
 */
export async function createDefaultCompanySettings(
  tx: Transaction,
  audit: AuditService,
  companyId: string,
  defaultLocale: Locale,
): Promise<CompanySettingsRow | undefined> {
  const [row] = await tx
    .insert(companySettings)
    .values({ companyId, workWeek: [...DEFAULT_WORK_WEEK], defaultLocale })
    .onConflictDoNothing()
    .returning();
  if (row !== undefined) {
    await audit.record({
      entityType: 'company_settings',
      entityId: companyId,
      action: 'create',
      companyId,
      changes: createdValues({ workWeek: row.workWeek, defaultLocale: row.defaultLocale }),
    });
  }
  return row;
}

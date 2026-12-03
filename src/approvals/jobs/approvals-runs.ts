import { Injectable, Logger } from '@nestjs/common';
import { localDateOf, localHourOf } from '../../attendance/time/local-time';
import { DbContext } from '../../db/db-context';
import { CompaniesService } from '../../org/companies/companies.service';
import { ApprovalEngineService } from '../engine/approval-engine.service';
import { REMIND_LOCAL_HOUR, VERIFY_LOCAL_HOUR } from './approvals-jobs';

/**
 * The approval engine's scheduled work (APR-01), one tenant transaction per company: the daily
 * reminder digest at 08:00 company time, the nightly safety check at 01:00, and the re-resolution
 * after an account is disabled.
 */
@Injectable()
export class ApprovalsRuns {
  private readonly logger = new Logger(ApprovalsRuns.name);

  constructor(
    private readonly db: DbContext,
    private readonly companies: CompaniesService,
    private readonly engine: ApprovalEngineService,
  ) {}

  async remind(now: Date = new Date(), companyId?: string): Promise<{ reminded: number }> {
    let reminded = 0;
    for (const company of await this.due(REMIND_LOCAL_HOUR, now, companyId)) {
      reminded += await this.db.withTenant(company.id, () =>
        this.engine.remindCompany(company.id, localDateOf(company.defaultTimezone, now), now),
      );
    }
    if (reminded > 0) {
      this.logger.log(`Sent ${reminded} approval reminders`);
    }
    return { reminded };
  }

  async verify(now: Date = new Date(), companyId?: string): Promise<{ changed: number }> {
    let changed = 0;
    for (const company of await this.due(VERIFY_LOCAL_HOUR, now, companyId)) {
      changed += await this.db.withTenant(company.id, () => this.engine.verifyCompany(company.id));
    }
    return { changed };
  }

  async userDisabled(userId: string): Promise<{ companies: number }> {
    let companies = 0;
    for (const company of await this.companies.all({ activeOnly: false })) {
      const changed = await this.db.withTenant(company.id, async () => {
        if (!(await this.engine.hasPendingAssignments(company.id, userId))) {
          return false;
        }
        await this.engine.reResolveCompany(company.id, 'approver_left');
        return true;
      });
      companies += changed ? 1 : 0;
    }
    return { companies };
  }

  private async due(hour: number, now: Date, companyId?: string) {
    if (companyId !== undefined) {
      return [await this.companies.require(companyId)];
    }
    return (await this.companies.all({ activeOnly: true })).filter(
      (company) => localHourOf(company.defaultTimezone, now) === hour,
    );
  }
}

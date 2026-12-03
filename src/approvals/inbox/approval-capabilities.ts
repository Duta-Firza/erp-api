import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DbContext } from '../../db/db-context';
import { CompanyCapabilities } from '../../iam/access/company-capabilities';
import { ApprovalInboxService } from './approval-inbox.service';

/** Registers `canApprove` for `/me` companies (APR-02), one tenant transaction per company. */
@Injectable()
export class ApprovalCapabilities implements OnModuleInit {
  constructor(
    private readonly capabilities: CompanyCapabilities,
    private readonly db: DbContext,
    private readonly inboxes: ApprovalInboxService,
  ) {}

  onModuleInit(): void {
    this.capabilities.register({
      flags: async (userId, companies) => {
        const flags = new Map<string, { canApprove: boolean }>();
        for (const company of companies) {
          const canApprove = await this.db.withTenant(company.companyId, () =>
            this.inboxes.canApprove(company.companyId, userId, company.permissions),
          );
          flags.set(company.companyId, { canApprove });
        }
        return flags;
      },
    });
  }
}

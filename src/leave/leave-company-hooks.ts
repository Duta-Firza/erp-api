import { Injectable, type OnModuleInit } from '@nestjs/common';
import { CompanyLifecycle } from '../org/companies/company-lifecycle';
import { LeaveSetupService } from './types/leave-setup.service';

/**
 * Registers leave with the company hooks (LEV-01): a new company gets its leave settings and the
 * template types and policies in its creation transaction. Any process that creates companies must
 * import `LeaveCoreModule`.
 */
@Injectable()
export class LeaveCompanyHooks implements OnModuleInit {
  constructor(
    private readonly lifecycle: CompanyLifecycle,
    private readonly setup: LeaveSetupService,
  ) {}

  onModuleInit(): void {
    this.lifecycle.register({
      companyCreated: async (companyId) => {
        await this.setup.seedCompany(companyId);
      },
    });
  }
}

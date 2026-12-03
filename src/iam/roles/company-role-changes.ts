import { Injectable } from '@nestjs/common';

/**
 * What other modules do when someone's company roles change (APR-01: pending role steps and the
 * HR Admin / Company Admin fallback are re-resolved). Approvals registers at startup, so IAM does
 * not depend on it (ADR 0010). Listeners run in the company's tenant transaction.
 */
export interface CompanyRoleChangeListener {
  rolesChanged(companyId: string, userId: string): Promise<void>;
}

@Injectable()
export class CompanyRoleChanges {
  private readonly listeners = new Set<CompanyRoleChangeListener>();

  register(listener: CompanyRoleChangeListener): void {
    this.listeners.add(listener);
  }

  async rolesChanged(companyId: string, userId: string): Promise<void> {
    for (const listener of this.listeners) {
      await listener.rolesChanged(companyId, userId);
    }
  }
}

import { Injectable } from '@nestjs/common';

/**
 * Employments as membership (ORG-03, PPL-01). The people module implements it and registers itself
 * at startup, so identity and access do not depend on the people module (which depends on them).
 */
export interface EmploymentSource {
  /** The user's active employments in the company (0 or 1), read in its tenant context. */
  activeEmploymentCount(userId: string, companyId: string): Promise<number>;
  /** Companies where the signed-in user has an active employment, read in the self context. */
  ownActiveEmploymentCompanyIds(): Promise<string[]>;
}

/**
 * The identity side of the employment lookup. Without a registered source (a process that does not
 * load the people module), nobody is a member through an employment, so access fails closed.
 */
@Injectable()
export class EmploymentDirectory {
  private source: EmploymentSource | undefined;

  register(source: EmploymentSource): void {
    if (this.source !== undefined && this.source !== source) {
      throw new Error('An employment source is already registered');
    }
    this.source = source;
  }

  async activeEmploymentCount(userId: string, companyId: string): Promise<number> {
    return this.source === undefined ? 0 : this.source.activeEmploymentCount(userId, companyId);
  }

  async ownActiveEmploymentCompanyIds(): Promise<string[]> {
    return this.source === undefined ? [] : this.source.ownActiveEmploymentCompanyIds();
  }
}

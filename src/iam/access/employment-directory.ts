import { Injectable } from '@nestjs/common';

/** A display summary of an active employment (IAM-04 group user detail). */
export interface ActiveEmploymentSummary {
  readonly id: string;
  readonly employeeNo: string;
  readonly joinDate: string;
  /** A pending last working day, if any. */
  readonly endDate: string | null;
  readonly departmentName: string | null;
  readonly primaryPositionTitle: string | null;
}

/**
 * Employments as membership (ORG-03, PPL-01). The people module implements it and registers itself
 * at startup, so identity and access do not depend on the people module (which depends on them).
 */
export interface EmploymentSource {
  /** The user's active employments in the company (0 or 1), read in its tenant context. */
  activeEmploymentCount(userId: string, companyId: string): Promise<number>;
  /** Companies where the signed-in user has an active employment, read in the self context. */
  ownActiveEmploymentCompanyIds(): Promise<string[]>;
  /** The user's active employment in the company, for display, read in its tenant context. */
  activeEmploymentSummary(
    userId: string,
    companyId: string,
  ): Promise<ActiveEmploymentSummary | null>;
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

  async activeEmploymentSummary(
    userId: string,
    companyId: string,
  ): Promise<ActiveEmploymentSummary | null> {
    return this.source === undefined
      ? null
      : this.source.activeEmploymentSummary(userId, companyId);
  }
}

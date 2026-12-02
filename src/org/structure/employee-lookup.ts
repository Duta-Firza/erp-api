import { Injectable } from '@nestjs/common';

/** Structure records that employees use (ORG-05, ORG-06). */
export type StructureUse = 'department' | 'position' | 'job_level';

/**
 * What the organization services need to know about employees. The people module (PPL-01)
 * implements it and registers itself at startup, so the organization core does not depend on the
 * people module (which depends on it).
 */
export interface EmployeeLookupSource {
  /**
   * Active employees that use the record in the company: placed in the department, holding the
   * position, or holding a position of the job level. Runs in the caller's tenant transaction.
   */
  countActiveEmployees(use: StructureUse, companyId: string, id: string): Promise<number>;
}

/**
 * The organization side of the employee lookup. Without a registered source (a process that does
 * not load the people module), no employee uses any record.
 */
@Injectable()
export class EmployeeLookup {
  private source: EmployeeLookupSource | undefined;

  register(source: EmployeeLookupSource): void {
    if (this.source !== undefined && this.source !== source) {
      throw new Error('An employee lookup source is already registered');
    }
    this.source = source;
  }

  async countActiveEmployees(use: StructureUse, companyId: string, id: string): Promise<number> {
    return this.source === undefined ? 0 : this.source.countActiveEmployees(use, companyId, id);
  }
}

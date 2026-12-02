import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { EMPLOYMENT_STATUSES } from '../../db/schema';

/** Structure records that employees use (ORG-05, ORG-06). */
export type StructureUse = 'department' | 'position' | 'job_level';

/** An employee as shown next to another record (a department head, a manager). */
export const employeeRefSchema = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    fullName: z.string(),
    status: z.enum(EMPLOYMENT_STATUSES),
  })
  .meta({ id: 'EmployeeRef', description: 'An employee, as shown next to a record.' });

export type EmployeeRef = z.infer<typeof employeeRefSchema>;

/**
 * What the organization services need to know about employees. The people module (PPL-01)
 * implements it and registers itself at startup, so the organization core does not depend on the
 * people module (which depends on it). Every method runs in the caller's tenant transaction.
 */
export interface EmployeeLookupSource {
  /**
   * Active employees that use the record in the company: placed in the department, holding the
   * position, or holding a position of the job level.
   */
  countActiveEmployees(use: StructureUse, companyId: string, id: string): Promise<number>;
  /** Whether the employee is active in the company. Locks the row against a concurrent end. */
  lockActiveEmployee(companyId: string, employeeId: string): Promise<boolean>;
  /** Summaries of the given employees of the company. */
  refs(companyId: string, ids: readonly string[]): Promise<Map<string, EmployeeRef>>;
}

/**
 * The organization side of the employee lookup. Without a registered source (a process that does
 * not load the people module), no employee uses any record and nobody can be made a head.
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

  async lockActiveEmployee(companyId: string, employeeId: string): Promise<boolean> {
    return this.source === undefined
      ? false
      : this.source.lockActiveEmployee(companyId, employeeId);
  }

  async refs(companyId: string, ids: readonly string[]): Promise<Map<string, EmployeeRef>> {
    return this.source === undefined || ids.length === 0
      ? new Map()
      : this.source.refs(companyId, ids);
  }
}

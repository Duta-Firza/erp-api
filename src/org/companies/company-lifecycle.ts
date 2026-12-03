import { Injectable } from '@nestjs/common';
import type { IsoWeekday } from '../../db/schema';

/**
 * What other modules do when a company changes. Attendance (ATT-02, ATT-03) registers at startup,
 * so the organization core does not depend on it (attendance depends on organization). Every hook
 * runs in the company's tenant transaction, so its writes and audit entries commit or roll back
 * with the change.
 */
export interface CompanyLifecycleListener {
  /** A company was just created (ORG-02), with its settings row (ORG-07). */
  companyCreated(companyId: string, settings: { readonly workWeek: IsoWeekday[] }): Promise<void>;
  /** The company work week changed (ORG-07). */
  workWeekChanged?(companyId: string, workWeek: IsoWeekday[]): Promise<void>;
}

/**
 * The organization side of the company hooks. A process that does not load a listener's module
 * simply skips its hooks: any process that creates companies or changes the work week (API, CLI)
 * must import `AttendanceCoreModule`.
 */
@Injectable()
export class CompanyLifecycle {
  private readonly listeners = new Set<CompanyLifecycleListener>();

  register(listener: CompanyLifecycleListener): void {
    this.listeners.add(listener);
  }

  async companyCreated(companyId: string, settings: { workWeek: IsoWeekday[] }): Promise<void> {
    for (const listener of this.listeners) {
      await listener.companyCreated(companyId, settings);
    }
  }

  async workWeekChanged(companyId: string, workWeek: IsoWeekday[]): Promise<void> {
    for (const listener of this.listeners) {
      await listener.workWeekChanged?.(companyId, workWeek);
    }
  }
}

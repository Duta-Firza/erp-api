import { Injectable } from '@nestjs/common';

/** What changed in the reporting structure (APR-01 re-resolution). */
export type ReportingChange = 'manager_changed' | 'position_changed' | 'approver_left';

/**
 * What other modules do when an employment changes. Attendance (ATT-07) and approvals (APR-01)
 * register at startup, so the people module depends on neither (ADR 0010). Listeners run in the
 * company's tenant transaction.
 */
export interface EmploymentChangeListener {
  /**
   * The days from `from` to `to` (`null`: up to today) may now fall inside or outside the
   * employment: it was created, its join date moved, or its end date was set or moved.
   */
  employmentDatesChanged?(
    companyId: string,
    employeeId: string,
    from: string,
    to: string | null,
  ): Promise<void>;
  /**
   * The reporting structure of the company changed (APR-01): a manager was set or changed, a
   * position was assigned or ended, or an employment ended.
   */
  reportingChanged?(companyId: string, change: ReportingChange): Promise<void>;
  /** An employment became `ended` (at once, or through the daily closing job). */
  employmentEnded?(companyId: string, employeeId: string): Promise<void>;
}

/** The people side of the employment hooks. Without a listener, nothing happens. */
@Injectable()
export class EmploymentChanges {
  private readonly listeners = new Set<EmploymentChangeListener>();

  register(listener: EmploymentChangeListener): void {
    this.listeners.add(listener);
  }

  async datesChanged(
    companyId: string,
    employeeId: string,
    from: string,
    to: string | null,
  ): Promise<void> {
    for (const listener of this.listeners) {
      await listener.employmentDatesChanged?.(companyId, employeeId, from, to);
    }
  }

  async reportingChanged(companyId: string, change: ReportingChange): Promise<void> {
    for (const listener of this.listeners) {
      await listener.reportingChanged?.(companyId, change);
    }
  }

  async ended(companyId: string, employeeId: string): Promise<void> {
    for (const listener of this.listeners) {
      await listener.employmentEnded?.(companyId, employeeId);
    }
  }
}

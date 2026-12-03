import { Injectable } from '@nestjs/common';

/**
 * What other modules do when an employment's dates change. Attendance (ATT-07) registers at startup
 * and recomputes the affected days, so the people module does not depend on attendance (ADR 0010).
 * Listeners run in the company's tenant transaction.
 */
export interface EmploymentChangeListener {
  /**
   * The days from `from` to `to` (`null`: up to today) may now fall inside or outside the
   * employment: it was created, its join date moved, or its end date was set or moved.
   */
  employmentDatesChanged(
    companyId: string,
    employeeId: string,
    from: string,
    to: string | null,
  ): Promise<void>;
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
      await listener.employmentDatesChanged(companyId, employeeId, from, to);
    }
  }
}

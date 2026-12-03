import { Injectable } from '@nestjs/common';

export interface WorkCalendarChange {
  readonly companyId: string;
  readonly employeeIds: readonly string[] | 'all';
  readonly from: string;
  /** `null`: open-ended. */
  readonly to: string | null;
}

/**
 * The hook attendance fires when the working calendar of employees changes (ATT-13): a holiday
 * added, archived, restored or its observance changed (ATT-01), a schedule assignment that starts
 * or ends, or an edit of a schedule's days (ATT-02). Leave registers and recounts its requests
 * (LEV-05). Listeners run in the change's transaction and enqueue their work after the commit.
 */
export interface WorkCalendarListener {
  changed(change: WorkCalendarChange): Promise<void>;
}

@Injectable()
export class WorkCalendarChanges {
  private readonly listeners = new Set<WorkCalendarListener>();

  register(listener: WorkCalendarListener): void {
    this.listeners.add(listener);
  }

  async changed(change: WorkCalendarChange): Promise<void> {
    for (const listener of this.listeners) {
      await listener.changed(change);
    }
  }
}

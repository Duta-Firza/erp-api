import { Injectable } from '@nestjs/common';

/**
 * What other modules do when an account changes (APR-01: a disabled user's pending approval steps
 * are re-resolved in every company, by a job queued after the commit). Approvals registers at
 * startup, so IAM does not depend on it (ADR 0010). Listeners run in the account change's
 * transaction.
 */
export interface UserAccountChangeListener {
  userDisabled(userId: string): Promise<void>;
}

@Injectable()
export class UserAccountChanges {
  private readonly listeners = new Set<UserAccountChangeListener>();

  register(listener: UserAccountChangeListener): void {
    this.listeners.add(listener);
  }

  async userDisabled(userId: string): Promise<void> {
    for (const listener of this.listeners) {
      await listener.userDisabled(userId);
    }
  }
}

import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { currentUserId } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { type UserRow, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { UserTokensService } from '../accounts/user-tokens.service';
import { GroupRoleAssignmentsService } from '../roles/group-role-assignments.service';
import { disablesLastActiveSuperAdmin } from '../roles/last-admin';
import { SessionsService } from '../sessions/sessions.service';
import { UserAccountChanges } from './user-account-changes';

/**
 * The Group Super Admin's account switches (IAM-04): sign a user out everywhere, disable an account
 * (status `disabled`, every session revoked, unused reset and activation tokens revoked) and enable
 * it again (nothing is restored). Disabling keeps every employment, role and audit entry.
 * Group-scoped tables: no database context needed. The caller checks `iam.user.manage`.
 */
@Injectable()
export class UserAccountsService {
  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
    private readonly tokens: UserTokensService,
    private readonly groupRoles: GroupRoleAssignmentsService,
    private readonly accountChanges: UserAccountChanges,
  ) {}

  /** Revokes every session of the user (`revoked_by_admin`), audited with the count. */
  async revokeSessions(userId: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      await this.lockUser(tx, userId);
      const revoked = await this.sessions.revokeAllForUser(userId, 'revoked_by_admin');
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'sessions_revoked',
        companyId: null,
        metadata: { count: revoked },
      });
      return revoked;
    });
  }

  /**
   * Disables the account. `422 CANNOT_DISABLE_SELF` for the caller's own account and
   * `422 LAST_SUPER_ADMIN` for the last active Group Super Admin. A disabled account stays as it is.
   */
  async disable(userId: string): Promise<void> {
    if (userId === currentUserId()) {
      throw new ProblemException({
        status: 422,
        code: 'CANNOT_DISABLE_SELF',
        detail: 'You cannot disable your own account.',
      });
    }
    await this.db.transaction(async (tx) => {
      const holders = await this.groupRoles.lockSuperAdmins(tx);
      const before = await this.lockUser(tx, userId);
      if (before.status === 'disabled') {
        return;
      }
      if (disablesLastActiveSuperAdmin(holders, userId)) {
        throw new ProblemException({
          status: 422,
          code: 'LAST_SUPER_ADMIN',
          detail: 'The last active Group Super Admin cannot be disabled.',
        });
      }
      const now = new Date();
      await tx
        .update(users)
        .set({ status: 'disabled', updatedAt: now })
        .where(eq(users.id, userId));
      const revokedSessions = await this.sessions.revokeAllForUser(userId, 'user_disabled', now);
      const revokedTokens = await this.tokens.revokeUnused(
        userId,
        ['password_reset', 'activation'],
        now,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'disable',
        companyId: null,
        changes: { status: { from: 'active', to: 'disabled' } },
        metadata: { revokedSessions, revokedTokens },
      });
      // APR-01: their pending approval steps move on (a job, after the commit).
      await this.accountChanges.userDisabled(userId);
    });
  }

  /** Enables a disabled account. Old sessions and tokens stay revoked. */
  async enable(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const before = await this.lockUser(tx, userId);
      if (before.status === 'active') {
        return;
      }
      await tx
        .update(users)
        .set({ status: 'active', updatedAt: new Date() })
        .where(eq(users.id, userId));
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'enable',
        companyId: null,
        changes: { status: { from: 'disabled', to: 'active' } },
      });
    });
  }

  private async lockUser(tx: Transaction, userId: string): Promise<UserRow> {
    const [row] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (row === undefined) {
      throw notFoundProblem('No such user.');
    }
    return row;
  }
}

import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, ilike, or } from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { DbContext } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import { type Locale, type UserRow, type UserStatus, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { UserTokensService } from '../accounts/user-tokens.service';
import { SessionsService } from '../sessions/sessions.service';

export interface NewUser {
  readonly email: string;
  readonly fullName: string;
  /** E.164. */
  readonly phone?: string | null | undefined;
  readonly locale: Locale;
  /** argon2id hash. Null leaves the account without a password (invitations, IAM-03). */
  readonly passwordHash: string | null;
}

/** Person data shared by every company (PPL-01). */
export interface PersonDataPatch {
  readonly fullName?: string | undefined;
  readonly phone?: string | null | undefined;
}

/** The user summary returned by login and `/me`. */
export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly locale: Locale;
  /** Set once file storage (PLT-02) exists. */
  readonly avatarUrl: string | null;
}

/** Reads and writes `users` (group-scoped: no database context needed). */
@Injectable()
export class UsersService {
  constructor(
    private readonly db: DbContext,
    private readonly sessions: SessionsService,
    private readonly tokens: UserTokensService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Creates an active user and audits it (never the password hash). The entry is group-level unless
   * `auditCompanyId` names the company whose action created the account (PPL-01).
   */
  async create(input: NewUser, options: { auditCompanyId?: string | null } = {}): Promise<UserRow> {
    return this.db.transaction(async (tx) => {
      const now = new Date();
      const [user] = await tx
        .insert(users)
        .values({
          email: input.email.trim(),
          fullName: input.fullName.trim(),
          phone: input.phone ?? null,
          locale: input.locale,
          passwordHash: input.passwordHash,
          passwordChangedAt: input.passwordHash === null ? null : now,
        })
        .returning();
      if (user === undefined) {
        throw new Error('insert into users returned nothing');
      }
      await this.audit.record({
        entityType: 'user',
        entityId: user.id,
        action: 'create',
        companyId: options.auditCompanyId ?? null,
        changes: createdValues({
          email: user.email,
          fullName: user.fullName,
          ...(user.phone === null ? {} : { phone: user.phone }),
          locale: user.locale,
          status: user.status,
          passwordSet: user.passwordHash !== null,
        }),
      });
      return user;
    });
  }

  /**
   * Replaces the password, revokes every session and every unused account token (password reset,
   * activation) of the user, and audits `user · password_reset` (no password data). Returns the
   * number of revoked sessions. `actorUserId` names the actor of a request without a session (a
   * reset by token).
   */
  async resetPassword(
    userId: string,
    passwordHash: string,
    options: { actorUserId?: string; metadata?: Readonly<Record<string, unknown>> } = {},
  ): Promise<number> {
    return this.db.transaction(async () => {
      const now = new Date();
      const revokedSessions = await this.setPassword(userId, passwordHash, now);
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'password_reset',
        companyId: null,
        metadata: { revokedSessions, ...options.metadata },
        ...(options.actorUserId === undefined ? {} : { actorUserId: options.actorUserId }),
      });
      return revokedSessions;
    });
  }

  /**
   * The signed-in user's own change (IAM-02): replaces the password, revokes every **other** session
   * and the unused account tokens, and audits `user · password_change`. Returns the number of revoked
   * sessions.
   */
  async changePassword(
    userId: string,
    passwordHash: string,
    currentSessionId: string,
  ): Promise<number> {
    return this.db.transaction(async () => {
      const revokedSessions = await this.setPassword(
        userId,
        passwordHash,
        new Date(),
        currentSessionId,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'password_change',
        companyId: null,
        metadata: { revokedSessions },
      });
      return revokedSessions;
    });
  }

  /**
   * Activates an account from an invitation (IAM-03): sets the password, `password_changed_at` and
   * `last_login_at`, revokes the user's other unused activation and reset tokens, and audits
   * `user · activate` under the inviting company. The caller then creates the session.
   */
  async activate(
    userId: string,
    passwordHash: string,
    audit: { companyId: string; metadata: Readonly<Record<string, unknown>> },
    now: Date = new Date(),
  ): Promise<UserRow> {
    return this.db.transaction(async (tx) => {
      await this.setPassword(userId, passwordHash, now);
      const [user] = await tx
        .update(users)
        .set({ lastLoginAt: now })
        .where(eq(users.id, userId))
        .returning();
      if (user === undefined) {
        throw new Error('activate() needs an existing user');
      }
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'activate',
        companyId: audit.companyId,
        actorUserId: userId,
        metadata: audit.metadata,
      });
      return user;
    });
  }

  /**
   * Any password set (IAM-02 clarification): the hash and `password_changed_at`, sessions revoked
   * (all, or all but `keepSessionId`), and unused reset and activation tokens revoked, so an old
   * invitation link stops working once the account is active.
   */
  private async setPassword(
    userId: string,
    passwordHash: string,
    now: Date,
    keepSessionId?: string,
  ): Promise<number> {
    await this.db.executor
      .update(users)
      .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
      .where(eq(users.id, userId));
    await this.tokens.revokeUnused(userId, ['password_reset', 'activation'], now);
    return this.sessions.revokeAllForUser(userId, 'password_reset', now, keepSessionId);
  }

  /**
   * Changes a person's name or phone (person data, PPL-01) and audits `user · update` with the
   * diff. The caller decides whether the edit is allowed. No-op patches write nothing.
   */
  async updatePersonData(
    userId: string,
    patch: PersonDataPatch,
    options: { auditCompanyId?: string | null } = {},
  ): Promise<UserRow> {
    return this.db.transaction(async (tx) => {
      const [before] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
      if (before === undefined) {
        throw new Error('updatePersonData() needs an existing user');
      }
      const fields: { fullName?: string; phone?: string | null } = {
        ...(patch.fullName === undefined ? {} : { fullName: patch.fullName }),
        ...(patch.phone === undefined ? {} : { phone: patch.phone }),
      };
      const changes = diffChanges({ fullName: before.fullName, phone: before.phone }, fields);
      if (!hasChanges(changes)) {
        return before;
      }
      const [after] = await tx
        .update(users)
        .set({ ...fields, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      if (after === undefined) {
        throw new Error('update of users returned nothing');
      }
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'update',
        companyId: options.auditCompanyId ?? null,
        changes,
      });
      return after;
    });
  }

  /** Case-insensitive (`citext`), after trimming. */
  async findByEmail(email: string): Promise<UserRow | undefined> {
    const [row] = await this.db.executor
      .select()
      .from(users)
      .where(eq(users.email, email.trim()))
      .limit(1);
    return row;
  }

  async findById(id: string): Promise<UserRow | undefined> {
    const [row] = await this.db.executor.select().from(users).where(eq(users.id, id)).limit(1);
    return row;
  }

  /** Records a successful login and, when given, a rehashed password. */
  async recordLogin(userId: string, now: Date, rehashed?: string): Promise<void> {
    await this.db.executor
      .update(users)
      .set({ lastLoginAt: now, ...(rehashed === undefined ? {} : { passwordHash: rehashed }) })
      .where(eq(users.id, userId));
  }

  /** Users by name or email, ordered by name (ORG-02 `GET /group/users`). */
  async search(query: {
    query?: string | undefined;
    limit: number;
    cursor?: string | undefined;
  }): Promise<{
    data: { id: string; email: string; fullName: string; status: UserStatus }[];
    nextCursor: string | null;
  }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    const rows = await this.db.executor
      .select({ id: users.id, email: users.email, fullName: users.fullName, status: users.status })
      .from(users)
      .where(
        and(
          pattern === undefined
            ? undefined
            : or(ilike(users.fullName, pattern), ilike(users.email, pattern)),
          after === undefined
            ? undefined
            : or(
                gt(users.fullName, after[0] ?? ''),
                and(eq(users.fullName, after[0] ?? ''), gt(users.id, after[1] ?? '')),
              ),
        ),
      )
      .orderBy(asc(users.fullName), asc(users.id))
      .limit(query.limit + 1);
    return toPage(rows, query.limit, (row) => [row.fullName, row.id]);
  }

  toSummary(user: UserRow): UserSummary {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      locale: user.locale,
      avatarUrl: null,
    };
  }
}

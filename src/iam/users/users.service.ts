import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DbContext } from '../../db/db-context';
import { type Locale, type UserRow, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { SessionsService } from '../sessions/sessions.service';

export interface NewUser {
  readonly email: string;
  readonly fullName: string;
  readonly locale: Locale;
  /** argon2id hash. Null leaves the account without a password (invitations, IAM-03). */
  readonly passwordHash: string | null;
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
    private readonly audit: AuditService,
  ) {}

  /** Creates an active user and audits it (never the password hash). */
  async create(input: NewUser): Promise<UserRow> {
    return this.db.transaction(async (tx) => {
      const now = new Date();
      const [user] = await tx
        .insert(users)
        .values({
          email: input.email.trim(),
          fullName: input.fullName.trim(),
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
        companyId: null,
        changes: createdValues({
          email: user.email,
          fullName: user.fullName,
          locale: user.locale,
          status: user.status,
          passwordSet: user.passwordHash !== null,
        }),
      });
      return user;
    });
  }

  /**
   * Replaces the password, revokes every session of the user and audits `user · password_reset`
   * (no password data). Returns the number of revoked sessions.
   */
  async resetPassword(userId: string, passwordHash: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      const now = new Date();
      await tx
        .update(users)
        .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
        .where(eq(users.id, userId));
      const revokedSessions = await this.sessions.revokeAllForUser(userId, 'password_reset', now);
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'password_reset',
        companyId: null,
        metadata: { revokedSessions },
      });
      return revokedSessions;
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

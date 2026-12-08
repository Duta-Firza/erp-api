import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { decodeCursor, toPage } from '../../common/pagination/cursor';
import { fieldProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import { escapeLike } from '../../db/errors';
import { type Locale, type UserRow, type UserStatus, userMfa, users } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues, diffChanges, hasChanges } from '../../platform/audit/audit-changes';
import { FilesService } from '../../platform/storage/files.service';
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

/** The user summary returned by login and activation. */
export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  readonly locale: Locale;
  /** The presigned photo URL (5 minutes), or `null` without a photo (PPL-05). */
  readonly avatarUrl: string | null;
}

/** The signed-in user's own profile: `user` of `GET /me` and the answer of `PATCH /me` (PPL-05). */
export interface OwnProfile extends UserSummary {
  readonly phone: string | null;
  readonly showPhoneInDirectory: boolean;
}

/** The person's own changes (PPL-05 `PATCH /me`). Undefined fields are left as they are. */
export interface ProfilePatch {
  readonly fullName?: string | undefined;
  /** E.164, or `null` to clear it. */
  readonly phone?: string | null | undefined;
  readonly locale?: Locale | undefined;
  /** A completed `avatar` upload of the same user, not used yet; `null` removes the photo. */
  readonly avatarFileId?: string | null | undefined;
  readonly showPhoneInDirectory?: boolean | undefined;
}

/** Reads and writes `users` (group-scoped: no database context needed). */
@Injectable()
export class UsersService {
  constructor(
    private readonly db: DbContext,
    private readonly sessions: SessionsService,
    private readonly tokens: UserTokensService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
  ) {}

  /**
   * Creates an active user and audits it (never the password hash). The entry is group-level unless
   * `auditCompanyId` names the company whose action created the account (PPL-01).
   */
  async create(
    input: NewUser,
    options: {
      auditCompanyId?: string | null;
      auditMetadata?: Readonly<Record<string, unknown>>;
    } = {},
  ): Promise<UserRow> {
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
        ...(options.auditMetadata === undefined ? {} : { metadata: options.auditMetadata }),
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

  /** Accounts of these emails (case-insensitive), for bulk checks (PPL-04 import). */
  async findManyByEmail(
    emails: readonly string[],
  ): Promise<{ id: string; email: string; passwordSet: boolean }[]> {
    if (emails.length === 0) {
      return [];
    }
    const rows = await this.db.executor
      .select({ id: users.id, email: users.email, passwordHash: users.passwordHash })
      .from(users)
      .where(inArray(users.email, [...new Set(emails.map((email) => email.trim()))]));
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      passwordSet: row.passwordHash !== null,
    }));
  }

  /** Users by ID (any status). */
  async findMany(ids: readonly string[]): Promise<UserRow[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.db.executor
      .select()
      .from(users)
      .where(inArray(users.id, [...new Set(ids)]));
  }

  async findById(id: string): Promise<UserRow | undefined> {
    const [row] = await this.db.executor.select().from(users).where(eq(users.id, id)).limit(1);
    return row;
  }

  /**
   * Stores a better hash of a password that was just verified, without recording a login (the
   * password step of a sign-in that waits for its second factor, OPS-05).
   */
  async storeRehashedPassword(userId: string, passwordHash: string): Promise<void> {
    await this.db.executor.update(users).set({ passwordHash }).where(eq(users.id, userId));
  }

  /** Records a successful login and, when given, a rehashed password. */
  async recordLogin(userId: string, now: Date, rehashed?: string): Promise<void> {
    await this.db.executor
      .update(users)
      .set({ lastLoginAt: now, ...(rehashed === undefined ? {} : { passwordHash: rehashed }) })
      .where(eq(users.id, userId));
  }

  /**
   * Users by name or email, ordered by name (ORG-02 and IAM-04 `GET /group/users`), with whether
   * 2FA is on. `mfa` filters by the 2FA state (OPS-05); the caller passes who requires 2FA.
   */
  async search(query: {
    query?: string | undefined;
    status?: UserStatus | undefined;
    mfa?: { state: 'enabled' | 'required_missing' | 'off'; requiredIds: readonly string[] };
    limit: number;
    cursor?: string | undefined;
  }): Promise<{
    data: {
      id: string;
      email: string;
      fullName: string;
      status: UserStatus;
      lastLoginAt: Date | null;
      mfaEnabled: boolean;
    }[];
    nextCursor: string | null;
  }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    const pattern =
      query.query === undefined || query.query === '' ? undefined : `%${escapeLike(query.query)}%`;
    const rows = await this.db.executor
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        status: users.status,
        lastLoginAt: users.lastLoginAt,
        mfaUserId: userMfa.userId,
      })
      .from(users)
      .leftJoin(userMfa, and(eq(userMfa.userId, users.id), eq(userMfa.status, 'active')))
      .where(
        and(
          pattern === undefined
            ? undefined
            : or(ilike(users.fullName, pattern), ilike(users.email, pattern)),
          query.status === undefined ? undefined : eq(users.status, query.status),
          query.mfa === undefined ? undefined : mfaFilter(query.mfa),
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
    const page = toPage(rows, query.limit, (row) => [row.fullName, row.id]);
    return {
      data: page.data.map(({ mfaUserId, ...row }) => ({ ...row, mfaEnabled: mfaUserId !== null })),
      nextCursor: page.nextCursor,
    };
  }

  /** The summary of login and activation, with the presigned photo URL. */
  async summary(user: UserRow): Promise<UserSummary> {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      locale: user.locale,
      avatarUrl: await this.avatarUrl(user.avatarFileId),
    };
  }

  /** The user's own profile (`GET /me` `user`, `PATCH /me`). */
  async profile(user: UserRow): Promise<OwnProfile> {
    return {
      ...(await this.summary(user)),
      phone: user.phone,
      showPhoneInDirectory: user.showPhoneInDirectory,
    };
  }

  /** The presigned URL of a profile photo (5 minutes), or `null` (PPL-05). */
  avatarUrl(avatarFileId: string | null): Promise<string | null> {
    return this.files.imageUrl(avatarFileId, 'avatar', null);
  }

  /**
   * The person's own profile change (PPL-05): name, phone, language, photo and the directory phone
   * setting, audited as `user · update` with the diff (group-level). A photo change runs in the
   * self context of the signed-in user, so a replaced or removed photo can be soft-deleted by its
   * owner (`shared_update`, ADR 0009); other changes need no context (the seed uses them too). The
   * new photo must be a completed `avatar` upload of the same user that no account uses yet, else
   * `422 FILE_NOT_FOUND` (as for logos, PLT-02). No-op patches write nothing.
   */
  async updateProfile(userId: string, patch: ProfilePatch): Promise<UserRow> {
    const open = <T>(fn: (tx: Transaction) => Promise<T>) =>
      patch.avatarFileId === undefined ? this.db.transaction(fn) : this.db.withSelf(fn);
    return open(async (tx) => {
      const [before] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
      if (before === undefined) {
        throw new Error('updateProfile() needs an existing user');
      }
      const fields = Object.fromEntries(
        Object.entries({
          fullName: patch.fullName,
          phone: patch.phone,
          locale: patch.locale,
          avatarFileId: patch.avatarFileId,
          showPhoneInDirectory: patch.showPhoneInDirectory,
        }).filter(([, value]) => value !== undefined),
      ) as Partial<
        Pick<UserRow, 'fullName' | 'phone' | 'locale' | 'avatarFileId' | 'showPhoneInDirectory'>
      >;
      const changes = diffChanges(
        {
          fullName: before.fullName,
          phone: before.phone,
          locale: before.locale,
          avatarFileId: before.avatarFileId,
          showPhoneInDirectory: before.showPhoneInDirectory,
        },
        fields,
      );
      if (!hasChanges(changes)) {
        return before;
      }
      if (fields.avatarFileId !== undefined && fields.avatarFileId !== before.avatarFileId) {
        if (fields.avatarFileId !== null) {
          await this.requireUnusedAvatar(userId, fields.avatarFileId);
        }
        if (before.avatarFileId !== null) {
          await this.files.softDelete(
            before.avatarFileId,
            fields.avatarFileId === null ? 'avatar_removed' : 'avatar_replaced',
          );
        }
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
        companyId: null,
        changes,
      });
      return after;
    });
  }

  /**
   * Sets or clears the default company (PPL-02) and audits `user · update` with
   * `defaultCompanyId` (and `metadata.reason`, for example `default_company_unavailable` when
   * `GET /me` clears a company the user can no longer open). The caller checks that the user can
   * open the company. Writes nothing when the value does not change.
   */
  async setDefaultCompany(
    userId: string,
    companyId: string | null,
    options: { reason?: string } = {},
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({ defaultCompanyId: users.defaultCompanyId })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (before === undefined || before.defaultCompanyId === companyId) {
        return;
      }
      await tx
        .update(users)
        .set({ defaultCompanyId: companyId, updatedAt: new Date() })
        .where(eq(users.id, userId));
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'update',
        companyId: null,
        changes: diffChanges(before, { defaultCompanyId: companyId }),
        ...(options.reason === undefined ? {} : { metadata: { reason: options.reason } }),
      });
    });
  }

  /** A completed `avatar` upload of this user that no account uses, or `422 FILE_NOT_FOUND`. */
  private async requireUnusedAvatar(userId: string, fileId: string): Promise<void> {
    const file = await this.files.findUsable(fileId, 'avatar');
    const [usedBy] = await this.db.executor
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.avatarFileId, fileId), ne(users.id, userId)))
      .limit(1);
    if (file === undefined || file.ownerUserId !== userId || usedBy !== undefined) {
      throw fieldProblem('FILE_NOT_FOUND', 'avatarFileId', 'No such photo upload of yours.');
    }
  }
}

/** The 2FA state filter of the group user list (OPS-05). */
function mfaFilter(filter: {
  state: 'enabled' | 'required_missing' | 'off';
  requiredIds: readonly string[];
}) {
  const required = [...filter.requiredIds];
  switch (filter.state) {
    case 'enabled':
      return isNotNull(userMfa.userId);
    case 'required_missing':
      return required.length === 0
        ? sql`false`
        : and(isNull(userMfa.userId), inArray(users.id, required));
    case 'off':
      return required.length === 0
        ? isNull(userMfa.userId)
        : and(isNull(userMfa.userId), notInArray(users.id, required));
  }
}

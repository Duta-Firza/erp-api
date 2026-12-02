import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gt, lte, ne, or, sql } from 'drizzle-orm';
import { currentRequestContext, currentUserId } from '../../common/context/request-context';
import { decodeCursor, encodeCursor } from '../../common/pagination/cursor';
import { ProblemException } from '../../common/problem/problem.exception';
import { conflictProblem, fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext, type Transaction } from '../../db/db-context';
import {
  type CompanyRow,
  type InvitationRow,
  type InvitationStatus,
  invitations,
  type UserRow,
  users,
} from '../../db/schema';
import { CompaniesService } from '../../org/companies/companies.service';
import { AuditService } from '../../platform/audit/audit.service';
import { createdValues } from '../../platform/audit/audit-changes';
import { EmailService } from '../../platform/email/email.service';
import { MembershipService } from '../access/membership.service';
import { AccountRateLimiter } from '../accounts/account-rate-limiter';
import { tokenInvalidProblem } from '../accounts/passwords.service';
import { ACTIVATION_TOKEN_TTL_MS, UserTokensService } from '../accounts/user-tokens.service';
import { RateLimiterUnavailableError } from '../auth/login-rate-limiter';
import { PasswordHasher } from '../passwords/password-hasher';
import { checkPassword, passwordPolicyProblem } from '../passwords/password-policy';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import {
  canResend,
  canRevoke,
  effectiveInvitationStatus,
  type InvitationSkipReason,
} from './invitation-rules';

/** IAM-03: at most 5 invitation emails per person per day (sends and resends). */
export const INVITATION_LIMIT = { perPerson: 5, windowSeconds: 24 * 3600 } as const;

const EXPIRES_IN_DAYS = Math.round(ACTIVATION_TOKEN_TTL_MS / (24 * 3600_000));

/** An invitation as the API returns it. */
export interface InvitationView {
  readonly row: InvitationRow;
  /** `sent` past its expiry shows as `expired`. */
  readonly status: InvitationStatus;
  readonly fullName: string;
}

export interface SendResult {
  readonly sent: number;
  readonly notified: number;
  readonly skipped: { userId: string; reason: InvitationSkipReason }[];
}

export interface InvitationListQuery {
  readonly status?: InvitationStatus | undefined;
  readonly userId?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** An email to queue once the invitation work of the request is done. */
type PendingEmail = Parameters<EmailService['send']>[0];

const sentAtText = sql<string>`to_char(${invitations.sentAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Invitations (IAM-03): HR invites members of the company. An account without a password gets a
 * 7-day activation link (`sent`); an account with one is only told (`notified`). Activation is
 * public, by token: the token gives the user, the self context finds the invitation and its company,
 * and the invitation is accepted in that company's tenant context. No group context, no bypass.
 */
@Injectable()
export class InvitationsService {
  private readonly logger = new Logger(InvitationsService.name);

  constructor(
    private readonly db: DbContext,
    private readonly audit: AuditService,
    private readonly users: UsersService,
    private readonly tokens: UserTokensService,
    private readonly sessions: SessionsService,
    private readonly hasher: PasswordHasher,
    private readonly membership: MembershipService,
    private readonly companies: CompaniesService,
    private readonly email: EmailService,
    private readonly limiter: AccountRateLimiter,
  ) {}

  /**
   * Invites each user (at most 100, each once) in the company's tenant transaction and reports the
   * skipped ones. The emails are queued last, so a queue failure rolls the invitations back.
   */
  async send(companyId: string, userIds: readonly string[]): Promise<SendResult> {
    return this.db.withTenant(companyId, async (tx) => {
      const company = await this.companies.require(companyId);
      const now = new Date();
      const result: { sent: number; notified: number; skipped: SendResult['skipped'] } = {
        sent: 0,
        notified: 0,
        skipped: [],
      };
      const emails: PendingEmail[] = [];
      for (const userId of new Set(userIds)) {
        const outcome = await this.sendOne(tx, company, userId, now);
        if ('skipped' in outcome) {
          result.skipped.push({ userId, reason: outcome.skipped });
          continue;
        }
        result[outcome.status === 'sent' ? 'sent' : 'notified'] += 1;
        emails.push(outcome.email);
      }
      for (const email of emails) {
        await this.email.send(email);
      }
      return result;
    });
  }

  /** Sends a new activation link for a pending or expired invitation (the old link stops working). */
  async resend(companyId: string, id: string): Promise<InvitationView> {
    return this.db.withTenant(companyId, async (tx) => {
      const now = new Date();
      const before = await this.lock(tx, companyId, id);
      if (!canResend(effectiveInvitationStatus(before, now))) {
        throw notPending();
      }
      const user = await this.requireUser(before.userId);
      if (user.passwordHash !== null) {
        throw conflictProblem(
          'ACCOUNT_ALREADY_ACTIVE',
          'This person has already activated their account. They can sign in.',
        );
      }
      if (user.status !== 'active') {
        throw conflictProblem('USER_DISABLED', 'This account is disabled.');
      }
      if (!(await this.membership.resolve(user.id, companyId)).member) {
        throw fieldProblem('USER_NOT_MEMBER', 'id', 'This person is no longer a member here.');
      }
      await this.expireStale(tx, companyId, user.id, now, id);
      if (await this.pendingInvitation(tx, companyId, user.id, now, id)) {
        throw conflictProblem('ALREADY_INVITED', 'A newer invitation is pending. Resend that one.');
      }
      const limit = await this.countInvitation(user.id);
      if (limit !== null) {
        throw new ProblemException({
          status: 429,
          code: 'RATE_LIMITED',
          detail: 'This person received too many invitations today. Try again tomorrow.',
          headers: { 'retry-after': String(limit) },
        });
      }
      const { token, row: tokenRow } = await this.tokens.issue(user.id, 'activation', {
        ttlMs: ACTIVATION_TOKEN_TTL_MS,
        ip: currentRequestContext()?.ip ?? null,
        now,
      });
      const [after] = await tx
        .update(invitations)
        .set({
          status: 'sent',
          activationTokenId: tokenRow.id,
          expiresAt: tokenRow.expiresAt,
          sentAt: now,
          email: user.email,
        })
        .where(and(eq(invitations.companyId, companyId), eq(invitations.id, id)))
        .returning();
      if (after === undefined) {
        throw new Error('update of invitations returned nothing');
      }
      await this.audit.record({
        entityType: 'invitation',
        entityId: id,
        action: 'resend',
        changes: {
          status: { from: before.status, to: 'sent' },
          expiresAt: {
            from: before.expiresAt?.toISOString() ?? null,
            to: tokenRow.expiresAt.toISOString(),
          },
        },
        metadata: { userId: user.id },
      });
      const company = await this.companies.require(companyId);
      await this.email.send(this.activationEmail(user, company, token));
      return { row: after, status: 'sent', fullName: user.fullName };
    });
  }

  /** Revokes a pending invitation: its link stops working. */
  async revoke(companyId: string, id: string): Promise<InvitationView> {
    return this.db.withTenant(companyId, async (tx) => {
      const now = new Date();
      const before = await this.lock(tx, companyId, id);
      if (!canRevoke(effectiveInvitationStatus(before, now))) {
        throw notPending();
      }
      if (before.activationTokenId !== null) {
        await this.tokens.revoke(before.activationTokenId, now);
      }
      const [after] = await tx
        .update(invitations)
        .set({ status: 'revoked', revokedAt: now })
        .where(and(eq(invitations.companyId, companyId), eq(invitations.id, id)))
        .returning();
      if (after === undefined) {
        throw new Error('update of invitations returned nothing');
      }
      await this.audit.record({
        entityType: 'invitation',
        entityId: id,
        action: 'revoke',
        changes: { status: { from: before.status, to: 'revoked' } },
        metadata: { userId: before.userId },
      });
      const user = await this.requireUser(before.userId);
      return { row: after, status: 'revoked', fullName: user.fullName };
    });
  }

  /** The company's invitations, newest first. `status` filters on the effective status. */
  async list(
    companyId: string,
    query: InvitationListQuery,
  ): Promise<{ data: InvitationView[]; nextCursor: string | null }> {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    return this.db.withTenant(companyId, async (tx) => {
      const now = new Date();
      const rows = await tx
        .select({ row: invitations, fullName: users.fullName, sentAtText })
        .from(invitations)
        .innerJoin(users, eq(users.id, invitations.userId))
        .where(
          and(
            eq(invitations.companyId, companyId),
            query.userId === undefined ? undefined : eq(invitations.userId, query.userId),
            statusFilter(query.status, now),
            after === undefined
              ? undefined
              : sql`(${invitations.sentAt}, ${invitations.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`,
          ),
        )
        .orderBy(desc(invitations.sentAt), desc(invitations.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        data: page.map((item) => ({
          row: item.row,
          status: effectiveInvitationStatus(item.row, now),
          fullName: item.fullName,
        })),
        nextCursor:
          rows.length > query.limit && last !== undefined
            ? encodeCursor([last.sentAtText, last.row.id])
            : null,
      };
    });
  }

  /** The public token check: only the email and the company name. */
  async check(token: string): Promise<{ email: string; companyName: string }> {
    const { user, company } = await this.resolveActivation(token, new Date());
    return { email: user.email, companyName: company.displayName };
  }

  /**
   * Activates the account of a valid activation token: sets the password (policy checked), accepts
   * the invitation in its company's tenant context and starts a session. Returns the session token
   * for the cookie.
   */
  async activate(
    token: string,
    password: string,
  ): Promise<{ user: UserRow; company: CompanyRow; sessionToken: string }> {
    const now = new Date();
    const resolved = await this.resolveActivation(token, now);
    const problems = checkPassword(password, { email: resolved.user.email });
    if (problems.length > 0) {
      throw passwordPolicyProblem(problems, 'password');
    }
    const passwordHash = await this.hasher.hash(password);
    const companyId = resolved.invitation.companyId;
    const context = currentRequestContext();
    return this.db.withTenant(companyId, async (tx) => {
      // Check again under row locks: the token and the invitation may have changed meanwhile.
      const again = await this.tokens.findUsable(token, 'activation', now);
      const [invitation] = await tx
        .select()
        .from(invitations)
        .where(
          and(eq(invitations.companyId, companyId), eq(invitations.id, resolved.invitation.id)),
        )
        .for('update');
      const user = await this.users.findById(resolved.user.id);
      if (
        !again.usable ||
        invitation === undefined ||
        effectiveInvitationStatus(invitation, now) !== 'sent' ||
        invitation.activationTokenId !== again.row.id ||
        user === undefined ||
        user.passwordHash !== null ||
        user.status !== 'active'
      ) {
        throw tokenInvalidProblem();
      }
      await this.tokens.consume(again.row.id, now);
      const activated = await this.users.activate(
        user.id,
        passwordHash,
        { companyId, metadata: { invitationId: invitation.id } },
        now,
      );
      const { session, token: sessionToken } = await this.sessions.create(
        user.id,
        { ip: context?.ip ?? null, userAgent: context?.userAgent ?? null },
        now,
      );
      await tx
        .update(invitations)
        .set({ status: 'accepted', acceptedAt: now })
        .where(and(eq(invitations.companyId, companyId), eq(invitations.id, invitation.id)));
      await this.audit.record({
        entityType: 'invitation',
        entityId: invitation.id,
        action: 'accept',
        actorUserId: user.id,
        changes: { status: { from: 'sent', to: 'accepted' } },
        metadata: { userId: user.id, sessionId: session.id },
      });
      return { user: activated, company: resolved.company, sessionToken };
    });
  }

  /**
   * Token → user (group-scoped `user_tokens`) → the invitation of that token, read in the self
   * context of that user (`self_read`) → its company. `TOKEN_INVALID` for anything that does not
   * lead to a pending invitation of an active company for an account without a password.
   */
  private async resolveActivation(token: string, now: Date) {
    const lookup = await this.db.transaction(() =>
      this.tokens.findUsable(token, 'activation', now),
    );
    if (!lookup.usable) {
      this.logger.warn(`Activation refused: ${lookup.rejection} token`);
      throw tokenInvalidProblem();
    }
    const user = await this.users.findById(lookup.row.userId);
    if (user === undefined || user.status !== 'active' || user.passwordHash !== null) {
      throw tokenInvalidProblem();
    }
    const [invitation] = await this.db.withSelf(
      (tx) =>
        tx
          .select()
          .from(invitations)
          .where(
            and(eq(invitations.userId, user.id), eq(invitations.activationTokenId, lookup.row.id)),
          )
          .limit(1),
      { userId: user.id },
    );
    if (invitation === undefined || effectiveInvitationStatus(invitation, now) !== 'sent') {
      throw tokenInvalidProblem();
    }
    const company = await this.companies.find(invitation.companyId);
    if (company === undefined || company.status !== 'active') {
      throw tokenInvalidProblem();
    }
    return { user, invitation, company };
  }

  private async sendOne(
    tx: Transaction,
    company: CompanyRow,
    userId: string,
    now: Date,
  ): Promise<
    { skipped: InvitationSkipReason } | { status: 'sent' | 'notified'; email: PendingEmail }
  > {
    const user = await this.users.findById(userId);
    if (user === undefined || !(await this.membership.resolve(userId, company.id)).member) {
      return { skipped: 'not_member' };
    }
    if (user.status !== 'active') {
      return { skipped: 'account_disabled' };
    }
    const passwordSet = user.passwordHash !== null;
    if (!passwordSet) {
      await this.expireStale(tx, company.id, user.id, now);
      if (await this.pendingInvitation(tx, company.id, user.id, now)) {
        return { skipped: 'already_invited' };
      }
    }
    if ((await this.countInvitation(user.id)) !== null) {
      return { skipped: 'rate_limited' };
    }
    const issued = passwordSet
      ? undefined
      : await this.tokens.issue(user.id, 'activation', {
          ttlMs: ACTIVATION_TOKEN_TTL_MS,
          ip: currentRequestContext()?.ip ?? null,
          now,
        });
    const [row] = await tx
      .insert(invitations)
      .values({
        companyId: company.id,
        userId: user.id,
        email: user.email,
        status: passwordSet ? 'notified' : 'sent',
        activationTokenId: issued?.row.id ?? null,
        expiresAt: issued?.row.expiresAt ?? null,
        invitedBy: currentUserId(),
        sentAt: now,
      })
      .returning();
    if (row === undefined) {
      throw new Error('insert into invitations returned nothing');
    }
    await this.audit.record({
      entityType: 'invitation',
      entityId: row.id,
      action: 'create',
      changes: createdValues({
        userId: row.userId,
        email: row.email,
        status: row.status,
        expiresAt: row.expiresAt?.toISOString() ?? null,
      }),
    });
    return issued === undefined
      ? {
          status: 'notified',
          email: {
            template: 'invitation_added',
            to: user.email,
            locale: user.locale,
            data: { fullName: user.fullName, companyName: company.displayName },
            companyId: company.id,
          },
        }
      : { status: 'sent', email: this.activationEmail(user, company, issued.token) };
  }

  private activationEmail(user: UserRow, company: CompanyRow, token: string): PendingEmail {
    return {
      template: 'invitation_activate',
      to: user.email,
      // The recipient's locale; every account has one (new accounts get the company default).
      locale: user.locale,
      data: {
        fullName: user.fullName,
        companyName: company.displayName,
        token,
        expiresInDays: EXPIRES_IN_DAYS,
      },
      companyId: company.id,
    };
  }

  /**
   * Counts one invitation email for the person. Returns `null` when allowed, else the seconds until
   * the window ends (the count is taken back). Redis down: `503`.
   */
  private async countInvitation(userId: string): Promise<number | null> {
    const key = `erp:invitations:user:${userId}`;
    try {
      const [count] = await this.limiter.hit([
        { key, limit: INVITATION_LIMIT.perPerson, windowSeconds: INVITATION_LIMIT.windowSeconds },
      ]);
      if (count?.over !== true) {
        return null;
      }
      await this.limiter.undo(key);
      this.logger.warn(`Invitation limit reached for user ${userId}`);
      return count.retryAfterSeconds;
    } catch (error) {
      if (error instanceof RateLimiterUnavailableError) {
        throw new ProblemException({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'Invitations are temporarily unavailable. Try again later.',
          cause: error,
        });
      }
      throw error;
    }
  }

  /** Marks the user's `sent` invitations whose link has expired as `expired` (before the job). */
  private async expireStale(
    tx: Transaction,
    companyId: string,
    userId: string,
    now: Date,
    exceptId?: string,
  ): Promise<void> {
    const expired = await tx
      .update(invitations)
      .set({ status: 'expired' })
      .where(
        and(
          eq(invitations.companyId, companyId),
          eq(invitations.userId, userId),
          eq(invitations.status, 'sent'),
          lte(invitations.expiresAt, now),
          exceptId === undefined ? undefined : ne(invitations.id, exceptId),
        ),
      )
      .returning({ id: invitations.id });
    for (const row of expired) {
      await this.audit.record({
        entityType: 'invitation',
        entityId: row.id,
        action: 'expire',
        changes: { status: { from: 'sent', to: 'expired' } },
        metadata: { userId },
      });
    }
  }

  private async pendingInvitation(
    tx: Transaction,
    companyId: string,
    userId: string,
    now: Date,
    exceptId?: string,
  ): Promise<boolean> {
    const [row] = await tx
      .select({ id: invitations.id })
      .from(invitations)
      .where(
        and(
          eq(invitations.companyId, companyId),
          eq(invitations.userId, userId),
          eq(invitations.status, 'sent'),
          gt(invitations.expiresAt, now),
          exceptId === undefined ? undefined : ne(invitations.id, exceptId),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  private async lock(tx: Transaction, companyId: string, id: string): Promise<InvitationRow> {
    const [row] = await tx
      .select()
      .from(invitations)
      .where(and(eq(invitations.companyId, companyId), eq(invitations.id, id)))
      .for('update');
    if (row === undefined) {
      throw notFoundProblem('No such invitation in this company.');
    }
    return row;
  }

  private async requireUser(userId: string): Promise<UserRow> {
    const user = await this.users.findById(userId);
    if (user === undefined) {
      throw new Error('invitation of a missing user');
    }
    return user;
  }
}

function notPending(): ProblemException {
  return conflictProblem('INVITATION_NOT_PENDING', 'This invitation is no longer pending.');
}

/** The SQL condition for an effective status (a `sent` invitation past its expiry is `expired`). */
function statusFilter(status: InvitationStatus | undefined, now: Date) {
  switch (status) {
    case undefined:
      return undefined;
    case 'sent':
      return and(eq(invitations.status, 'sent'), gt(invitations.expiresAt, now));
    case 'expired':
      return or(
        eq(invitations.status, 'expired'),
        and(eq(invitations.status, 'sent'), lte(invitations.expiresAt, now)),
      );
    default:
      return eq(invitations.status, status);
  }
}

import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { currentRequestContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import type { SessionMfaMethod, UserRow } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { NotificationService } from '../../platform/notifications/notification.service';
import { MfaService } from '../mfa/mfa.service';
import {
  MFA_CHALLENGE_MAX_ATTEMPTS,
  MfaChallenges,
  MfaChallengeUnavailableError,
} from '../mfa/mfa-challenges';
import type { AccountSecurityPayload } from '../mfa/mfa-notifications';
import { PasswordHasher } from '../passwords/password-hasher';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import { LoginRateLimiter, RateLimiterUnavailableError } from './login-rate-limiter';

export interface LoginInput {
  readonly email: string;
  readonly password: string;
}

/** The second factors a challenge accepts. */
export type MfaLoginMethod = 'totp' | 'recovery_code';

/** The password step's outcome: signed in, or a second factor is needed (OPS-05). */
export type LoginResult =
  | { readonly status: 'signed_in'; readonly user: UserRow; readonly token: string }
  | {
      readonly status: 'mfa_required';
      readonly challengeToken: string;
      readonly expiresAt: Date;
      readonly methods: MfaLoginMethod[];
    };

/** The second step's input: a TOTP code or a recovery code, never both. */
export type SecondFactor = { readonly code: string } | { readonly recoveryCode: string };

const INVALID_CREDENTIALS = 'The email or password is incorrect.';

function challengeInvalid(): ProblemException {
  return new ProblemException({
    status: 401,
    code: 'MFA_CHALLENGE_INVALID',
    detail: 'The sign-in has expired. Enter your email and password again.',
  });
}

/** Login with an optional second factor (IAM-01, OPS-05) and logout. */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly db: DbContext,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    private readonly hasher: PasswordHasher,
    private readonly limiter: LoginRateLimiter,
    private readonly audit: AuditService,
    private readonly mfa: MfaService,
    private readonly challenges: MfaChallenges,
    private readonly notifications: NotificationService,
  ) {}

  /**
   * Verifies the credentials. Unknown emails and wrong passwords fail the same way, with similar
   * timing. The raw email is never logged or stored: logs carry its hash. A user without 2FA gets a
   * new session; a user with 2FA gets a 5-minute challenge instead, and the session waits for the
   * second step (`verifySecondFactor`).
   */
  async login(input: LoginInput): Promise<LoginResult> {
    const context = currentRequestContext();
    const ip = context?.ip ?? 'unknown';
    const email = input.email.trim();
    const emailHash = hashEmail(email);

    const block = await this.limited(() => this.limiter.check(emailHash, ip));
    if (block !== null) {
      throw new ProblemException({
        status: 429,
        code: 'TOO_MANY_ATTEMPTS',
        detail: 'Too many failed sign-in attempts. Try again later.',
        headers: { 'retry-after': String(block.retryAfterSeconds) },
      });
    }

    const user = await this.users.findByEmail(email);
    const passwordHash = user?.passwordHash ?? null;
    const valid =
      passwordHash === null
        ? await this.hasher.verifyDummy(input.password)
        : await this.hasher.verify(passwordHash, input.password);

    if (user === undefined || passwordHash === null || !valid) {
      const { emailLocked } = await this.limited(() => this.limiter.recordFailure(emailHash, ip));
      this.logger.warn(`Login failed for email hash ${emailHash}${emailLocked ? ' (locked)' : ''}`);
      if (user !== undefined) {
        await this.db.transaction(async () => {
          await this.audit.record({
            entityType: 'user',
            entityId: user.id,
            action: 'login_failed',
            actorUserId: user.id,
          });
          if (emailLocked) {
            await this.audit.record({
              entityType: 'user',
              entityId: user.id,
              action: 'login_locked',
              actorUserId: user.id,
            });
          }
        });
      }
      throw new ProblemException({
        status: 401,
        code: 'INVALID_CREDENTIALS',
        detail: INVALID_CREDENTIALS,
      });
    }

    if (user.status !== 'active') {
      throw new ProblemException({
        status: 403,
        code: 'ACCOUNT_DISABLED',
        detail: 'This account is disabled.',
      });
    }

    await this.limited(() => this.limiter.reset(emailHash));
    const rehashed = this.hasher.needsRehash(passwordHash)
      ? await this.hasher.hash(input.password)
      : undefined;
    const now = new Date();

    if (await this.mfa.isEnabled(user.id)) {
      // `last_login_at` waits for the second step; a better hash of the right password can be
      // stored now, while the password is at hand.
      if (rehashed !== undefined) {
        await this.users.storeRehashedPassword(user.id, rehashed);
      }
      const challenge = await this.secondFactorStore(() => this.challenges.create(user.id, now));
      const methods: MfaLoginMethod[] =
        (await this.mfa.recoveryCodesRemaining(user.id)) > 0 ? ['totp', 'recovery_code'] : ['totp'];
      return {
        status: 'mfa_required',
        challengeToken: challenge.token,
        expiresAt: challenge.expiresAt,
        methods,
      };
    }

    const { token } = await this.startSession(user, now, {
      ...(rehashed === undefined ? {} : { rehashed }),
    });
    return { status: 'signed_in', user, token };
  }

  /**
   * The second sign-in step (OPS-05): the challenge of the `erp_mfa` cookie and a TOTP code or an
   * unused recovery code. On success the session is created with `mfa_verified_at` and the challenge
   * ends. Wrong codes count per challenge (5 end it), per user (5 within the window lock the second
   * factor and notify the user) and toward the login limit per IP. Redis down: `503`.
   */
  async verifySecondFactor(
    challengeToken: string | undefined,
    factor: SecondFactor,
  ): Promise<{ user: UserRow; token: string; recoveryCodesRemaining: number | null }> {
    const context = currentRequestContext();
    const ip = context?.ip ?? 'unknown';
    if (challengeToken === undefined || challengeToken === '') {
      throw challengeInvalid();
    }
    const challenge = await this.secondFactorStore(() => this.challenges.find(challengeToken));
    if (challenge === null) {
      throw challengeInvalid();
    }
    const { userId } = challenge;

    const ipBlock = await this.limited(() => this.limiter.checkIp(ip));
    const lockedFor = await this.secondFactorStore(() => this.challenges.lockedFor(userId));
    const retryAfter = lockedFor > 0 ? lockedFor : (ipBlock?.retryAfterSeconds ?? 0);
    if (retryAfter > 0) {
      throw tooManyAttempts(retryAfter);
    }

    const user = await this.users.findById(userId);
    if (user === undefined || !(await this.mfa.isEnabled(userId))) {
      // The 2FA was reset meanwhile: the password step decides again.
      await this.secondFactorStore(() => this.challenges.end(challengeToken));
      throw challengeInvalid();
    }
    if (user.status !== 'active') {
      await this.secondFactorStore(() => this.challenges.end(challengeToken));
      throw new ProblemException({
        status: 403,
        code: 'ACCOUNT_DISABLED',
        detail: 'This account is disabled.',
      });
    }

    const now = new Date();
    let method: Extract<SessionMfaMethod, MfaLoginMethod>;
    let remaining: number | null = null;
    let accepted: boolean;
    if ('code' in factor) {
      method = 'totp';
      accepted = await this.mfa.verifyTotpCode(userId, factor.code, now);
    } else {
      method = 'recovery_code';
      const result = await this.mfa.useRecoveryCode(userId, factor.recoveryCode, now);
      accepted = result.used;
      remaining = result.remaining;
    }

    if (!accepted) {
      await this.secondFactorFailed(challengeToken, userId, ip, method);
    }

    await this.secondFactorStore(() => this.challenges.end(challengeToken));
    await this.secondFactorStore(() => this.challenges.resetUserFailures(userId));
    const { token } = await this.startSession(user, now, {
      mfa: { method, verifiedAt: now },
      ...(method === 'recovery_code' ? { recoveryCodesRemaining: remaining ?? 0 } : {}),
    });
    return { user, token, recoveryCodesRemaining: remaining };
  }

  /**
   * Counts a wrong second factor everywhere it counts, audits it, and throws the answer: the lock
   * (`429`), the end of the challenge (`401 MFA_CHALLENGE_INVALID`) or `401 MFA_CODE_INVALID` with
   * the attempts left.
   */
  private async secondFactorFailed(
    challengeToken: string,
    userId: string,
    ip: string,
    method: MfaLoginMethod,
  ): Promise<never> {
    const attempts = await this.secondFactorStore(() =>
      this.challenges.recordAttempt(challengeToken),
    );
    const { locked } = await this.secondFactorStore(() =>
      this.challenges.recordUserFailure(userId),
    );
    await this.limited(() => this.limiter.recordIpFailure(ip));
    this.logger.warn(`Second factor failed for user ${userId}${locked ? ' (locked)' : ''}`);
    await this.db.transaction(async () => {
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'mfa_failed',
        actorUserId: userId,
        companyId: null,
        metadata: { method },
      });
      if (locked) {
        await this.audit.record({
          entityType: 'user',
          entityId: userId,
          action: 'mfa_locked',
          actorUserId: userId,
          companyId: null,
          metadata: { lockoutMinutes: this.limiter.lockoutMinutes },
        });
        const payload: AccountSecurityPayload = { event: 'mfa_locked' };
        await this.notifications.notify({
          userId,
          companyId: null,
          type: 'account.security',
          payload,
        });
      }
    });
    if (locked) {
      await this.secondFactorStore(() => this.challenges.end(challengeToken));
      throw tooManyAttempts(this.limiter.lockoutMinutes * 60);
    }
    if (attempts >= MFA_CHALLENGE_MAX_ATTEMPTS) {
      await this.secondFactorStore(() => this.challenges.end(challengeToken));
      throw challengeInvalid();
    }
    throw new ProblemException({
      status: 401,
      code: 'MFA_CODE_INVALID',
      detail: 'The code is incorrect.',
      extensions: { attemptsLeft: MFA_CHALLENGE_MAX_ATTEMPTS - attempts },
    });
  }

  /**
   * Creates the session, records the login and audits `user · login` (with the second factor when
   * there was one). A recovery code also notifies the user with the codes left.
   */
  private async startSession(
    user: UserRow,
    now: Date,
    options: {
      rehashed?: string;
      mfa?: { method: SessionMfaMethod; verifiedAt: Date };
      recoveryCodesRemaining?: number;
    },
  ): Promise<{ token: string }> {
    const context = currentRequestContext();
    return this.db.transaction(async () => {
      await this.users.recordLogin(user.id, now, options.rehashed);
      const { session, token } = await this.sessions.create(
        user.id,
        { ip: context?.ip ?? null, userAgent: context?.userAgent ?? null },
        now,
        options.mfa,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: user.id,
        action: 'login',
        actorUserId: user.id,
        companyId: null,
        metadata: {
          sessionId: session.id,
          ...(options.rehashed ? { passwordRehashed: true } : {}),
          ...(options.mfa === undefined ? {} : { mfaMethod: options.mfa.method }),
          ...(options.mfa?.method === 'recovery_code' ? { recoveryCodeUsed: true } : {}),
        },
      });
      if (options.recoveryCodesRemaining !== undefined) {
        const payload: AccountSecurityPayload = {
          event: 'recovery_code_used',
          remaining: options.recoveryCodesRemaining,
        };
        await this.notifications.notify({
          userId: user.id,
          companyId: null,
          type: 'account.security',
          payload,
        });
      }
      return { token };
    });
  }

  /** Revokes the current session and audits the logout. */
  async logout(sessionId: string, userId: string): Promise<void> {
    await this.db.transaction(async () => {
      await this.sessions.revoke(sessionId, 'logout');
      await this.audit.record({
        entityType: 'user',
        entityId: userId,
        action: 'logout',
        metadata: { sessionId },
      });
    });
  }

  /** Challenge store calls fail closed: when Redis is down, the second factor answers 503. */
  private async secondFactorStore<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof MfaChallengeUnavailableError) {
        throw new ProblemException({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'Sign-in is temporarily unavailable. Try again later.',
          cause: error,
        });
      }
      throw error;
    }
  }

  /** Rate-limiter calls fail closed: when Redis is down, login answers 503. */
  private async limited<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof RateLimiterUnavailableError) {
        throw new ProblemException({
          status: 503,
          code: 'SERVICE_UNAVAILABLE',
          detail: 'Sign-in is temporarily unavailable. Try again later.',
          cause: error,
        });
      }
      throw error;
    }
  }
}

function tooManyAttempts(retryAfterSeconds: number): ProblemException {
  return new ProblemException({
    status: 429,
    code: 'TOO_MANY_ATTEMPTS',
    detail: 'Too many failed attempts. Try again later.',
    headers: { 'retry-after': String(retryAfterSeconds) },
  });
}

/** SHA-256 of the trimmed, lower-cased email: the rate-limit key and the only form in logs. */
export function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

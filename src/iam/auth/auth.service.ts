import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { currentRequestContext } from '../../common/context/request-context';
import { ProblemException } from '../../common/problem/problem.exception';
import { DbContext } from '../../db/db-context';
import type { UserRow } from '../../db/schema';
import { AuditService } from '../../platform/audit/audit.service';
import { PasswordHasher } from '../passwords/password-hasher';
import { SessionsService } from '../sessions/sessions.service';
import { UsersService } from '../users/users.service';
import { LoginRateLimiter, RateLimiterUnavailableError } from './login-rate-limiter';

export interface LoginInput {
  readonly email: string;
  readonly password: string;
}

const INVALID_CREDENTIALS = 'The email or password is incorrect.';

/** Login and logout (IAM-01). */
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
  ) {}

  /**
   * Verifies the credentials and creates a new session. Unknown emails and wrong passwords fail the
   * same way, with similar timing. The raw email is never logged or stored: logs carry its hash.
   */
  async login(input: LoginInput): Promise<{ user: UserRow; token: string }> {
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
    return this.db.transaction(async () => {
      await this.users.recordLogin(user.id, now, rehashed);
      const { session, token } = await this.sessions.create(
        user.id,
        { ip: context?.ip ?? null, userAgent: context?.userAgent ?? null },
        now,
      );
      await this.audit.record({
        entityType: 'user',
        entityId: user.id,
        action: 'login',
        actorUserId: user.id,
        metadata: { sessionId: session.id, ...(rehashed ? { passwordRehashed: true } : {}) },
      });
      return { user, token };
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

/** SHA-256 of the trimmed, lower-cased email: the rate-limit key and the only form in logs. */
export function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

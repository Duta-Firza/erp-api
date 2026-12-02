import { Injectable, Logger } from '@nestjs/common';
import { runWithContext } from '../../common/context/request-context';
import { DbContext } from '../../db/db-context';
import { AuditService } from '../../platform/audit/audit.service';
import { EmailService } from '../../platform/email/email.service';
import { hashEmail } from '../auth/auth.service';
import {
  IamJob,
  type PasswordResetRequestData,
  type PasswordResetRequestOutcome,
} from '../jobs/iam.queue';
import { UsersService } from '../users/users.service';
import { PASSWORD_RESET_TOKEN_TTL_MS, UserTokensService } from './user-tokens.service';

/**
 * Worker side of a password reset request (IAM-02). For an active user (with or without a
 * password yet), issues a 30-minute `password_reset` token (revoking earlier ones), audits
 * `user · password_reset_requested`, and queues the `password_reset` email in the user's locale.
 * Disabled users get no email. Unknown emails leave no trace but a log line with the email hash.
 */
@Injectable()
export class PasswordResetIssuer {
  private readonly logger = new Logger(PasswordResetIssuer.name);

  constructor(
    private readonly db: DbContext,
    private readonly users: UsersService,
    private readonly tokens: UserTokensService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
  ) {}

  /** Runs in the context of the original request (request ID, IP, user agent) for the audit. */
  async process(data: PasswordResetRequestData): Promise<PasswordResetRequestOutcome> {
    return runWithContext(
      {
        requestId: data.requestId,
        ip: data.ip,
        userAgent: data.userAgent,
        actor: { type: 'system', job: IamJob.RequestPasswordReset },
        tenant: null,
        groupScopeGranted: false,
      },
      () => this.issue(data),
    );
  }

  private async issue(data: PasswordResetRequestData): Promise<PasswordResetRequestOutcome> {
    const user = await this.users.findByEmail(data.email);
    if (user === undefined) {
      this.logger.log(
        `Password reset requested for an unknown email (hash ${hashEmail(data.email)})`,
      );
      return 'no_account';
    }
    if (user.status !== 'active') {
      await this.db.transaction(() =>
        this.audit.record({
          entityType: 'user',
          entityId: user.id,
          action: 'password_reset_requested',
          companyId: null,
          actorUserId: user.id,
          metadata: { emailSent: false, reason: 'user_disabled' },
        }),
      );
      return 'user_disabled';
    }
    const { token, row } = await this.db.transaction(async () => {
      const issued = await this.tokens.issue(user.id, 'password_reset', {
        ttlMs: PASSWORD_RESET_TOKEN_TTL_MS,
        ip: data.ip,
      });
      await this.audit.record({
        entityType: 'user',
        entityId: user.id,
        action: 'password_reset_requested',
        companyId: null,
        actorUserId: user.id,
        metadata: {
          emailSent: true,
          tokenId: issued.row.id,
          expiresAt: issued.row.expiresAt.toISOString(),
          ...(user.passwordHash === null ? { neverActivated: true } : {}),
        },
      });
      return issued;
    });
    await this.email.send({
      template: 'password_reset',
      to: user.email,
      locale: user.locale,
      data: {
        fullName: user.fullName,
        token,
        expiresInMinutes: Math.round(PASSWORD_RESET_TOKEN_TTL_MS / 60_000),
      },
    });
    this.logger.log(`Password reset email queued (token ${row.id})`);
    return 'sent';
  }
}

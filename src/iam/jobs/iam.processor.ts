import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job, UnrecoverableError } from 'bullmq';
import { runWithContext, systemContext } from '../../common/context/request-context';
import { MonitoredWorkerHost } from '../../monitoring/monitored-worker-host';
import { CompaniesService } from '../../org/companies/companies.service';
import { PasswordResetIssuer } from '../accounts/password-reset-issuer';
import { UserTokensService } from '../accounts/user-tokens.service';
import { InvitationExpiry } from '../invitations/invitation-expiry';
import { SessionsService } from '../sessions/sessions.service';
import {
  type ExpireInvitationsResult,
  IAM_QUEUE,
  IamJob,
  type PasswordResetRequestData,
  type PasswordResetRequestResult,
  type PurgeSessionsResult,
  type PurgeTokensResult,
} from './iam.queue';

type IamJobRecord = Job<Partial<PasswordResetRequestData>>;

@Processor(IAM_QUEUE)
export class IamProcessor extends MonitoredWorkerHost {
  private readonly logger = new Logger(IamProcessor.name);

  constructor(
    private readonly sessions: SessionsService,
    private readonly passwordResets: PasswordResetIssuer,
    private readonly invitations: InvitationExpiry,
    private readonly companies: CompaniesService,
    private readonly tokens: UserTokensService,
  ) {
    super();
  }

  async process(
    job: IamJobRecord,
  ): Promise<
    PurgeSessionsResult | PasswordResetRequestResult | ExpireInvitationsResult | PurgeTokensResult
  > {
    switch (job.name) {
      case IamJob.PurgeSessions: {
        const deleted = await runWithContext(systemContext(job.name), () =>
          this.sessions.purgeExpired(),
        );
        this.logger.log(`Purged ${deleted} ended sessions`);
        return { deleted };
      }
      case IamJob.RequestPasswordReset:
        return this.requestPasswordReset(job);
      case IamJob.ExpireInvitations:
        return runWithContext(systemContext(job.name), () => this.expireInvitations());
      case IamJob.PurgeTokens: {
        const deleted = await runWithContext(systemContext(job.name), () =>
          this.tokens.purgeEnded(),
        );
        this.logger.log(`Purged ${deleted} ended account tokens`);
        return { deleted };
      }
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue "${IAM_QUEUE}"`);
    }
  }

  /** One tenant transaction per company (multi-tenancy.md, background jobs). */
  async expireInvitations(now: Date = new Date()): Promise<ExpireInvitationsResult> {
    const companies = await this.companies.all({ activeOnly: false });
    let expired = 0;
    for (const company of companies) {
      expired += await this.invitations.expireDue(company.id, now);
    }
    this.logger.log(`Expired ${expired} invitations in ${companies.length} companies`);
    return { companies: companies.length, expired };
  }

  private async requestPasswordReset(job: IamJobRecord): Promise<PasswordResetRequestResult> {
    try {
      const { email, ip, requestId, userAgent } = job.data;
      if (typeof email !== 'string') {
        throw new UnrecoverableError('The password reset job has no email');
      }
      const outcome = await this.passwordResets.process({
        email,
        ip: ip ?? null,
        requestId: requestId ?? null,
        userAgent: userAgent ?? null,
      });
      return { outcome };
    } catch (error) {
      // The last attempt failed: keep the request ID only, never the typed email address.
      if (error instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await job.updateData({ requestId: job.data.requestId ?? null });
      }
      throw error;
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`);
  }
}

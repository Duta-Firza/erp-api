import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../../org/org-core.module';
import { EmailModule } from '../../platform/email/email.module';
import { AccountRateLimiter } from '../accounts/account-rate-limiter';
import { IamCoreModule } from '../iam-core.module';
import { InvitationsService } from './invitations.service';

/**
 * The invitation service (IAM-03) and its rate limiter, for the API (`IamModule`) and the worker
 * (PPL-04 imports invite new accounts). Needs Redis (`REDIS`) and the email queue.
 */
@Module({
  imports: [IamCoreModule, OrgCoreModule, EmailModule],
  providers: [InvitationsService, AccountRateLimiter],
  exports: [InvitationsService, AccountRateLimiter],
})
export class InvitationsCoreModule {}

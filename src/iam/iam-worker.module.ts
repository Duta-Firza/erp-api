import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { OrgCoreModule } from '../org/org-core.module';
import { EmailModule } from '../platform/email/email.module';
import { PasswordResetIssuer } from './accounts/password-reset-issuer';
import { IamCoreModule } from './iam-core.module';
import { IamProcessor } from './jobs/iam.processor';
import { IAM_QUEUE } from './jobs/iam.queue';
import { IamJobScheduler } from './jobs/iam-job-scheduler';

/**
 * The IAM part of the worker: the `iam` queue, its processor and its schedules (session purge,
 * invitation expiry), and the password reset requests (IAM-02), which send email.
 */
@Module({
  imports: [
    IamCoreModule,
    OrgCoreModule,
    EmailModule,
    BullModule.registerQueue({ name: IAM_QUEUE }),
  ],
  providers: [IamProcessor, IamJobScheduler, PasswordResetIssuer],
})
export class IamWorkerModule {}

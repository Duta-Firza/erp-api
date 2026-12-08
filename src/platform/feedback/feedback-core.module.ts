import { Module } from '@nestjs/common';
import { IamCoreModule } from '../../iam/iam-core.module';
import { FeedbackService } from './feedback.service';
import { FeedbackNotificationTypes } from './feedback-notifications';
import { FeedbackPurge } from './feedback-purge';

/**
 * Feedback (OPS-06) without HTTP: the service, the purge, and the notification types, which every
 * process that renders or delivers notifications registers (the API and the worker).
 */
@Module({
  imports: [IamCoreModule],
  providers: [FeedbackService, FeedbackPurge, FeedbackNotificationTypes],
  exports: [FeedbackService, FeedbackPurge],
})
export class FeedbackCoreModule {}

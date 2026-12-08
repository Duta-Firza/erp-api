import { Module } from '@nestjs/common';
import { GroupFeedbackController, MyFeedbackController } from './feedback.controller';
import { FeedbackCoreModule } from './feedback-core.module';
import { FeedbackRateLimit } from './feedback-rate-limit';

/** "Kirim masukan", "Masukan saya" and the feedback inbox in the API (OPS-06). */
@Module({
  imports: [FeedbackCoreModule],
  controllers: [MyFeedbackController, GroupFeedbackController],
  providers: [FeedbackRateLimit],
})
export class FeedbackModule {}

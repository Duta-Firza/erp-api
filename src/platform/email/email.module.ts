import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EMAIL_QUEUE } from './email.queue';
import { EmailService } from './email.service';

/**
 * Sending transactional emails (PLT-03): the `email` queue and `EmailService`. Import it where
 * emails are sent; the process must also import `queueRootModule()`.
 */
@Module({
  imports: [BullModule.registerQueue({ name: EMAIL_QUEUE })],
  providers: [EmailService],
  exports: [EmailService],
})
export class EmailModule {}

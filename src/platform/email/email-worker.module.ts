import { Module } from '@nestjs/common';
import { EmailModule } from './email.module';
import { EmailProcessor } from './email.processor';
import { EmailBranding } from './email-branding';
import { MailTransport } from './mail-transport';

/** The email part of the worker (PLT-03): renders and sends the jobs of the `email` queue. */
@Module({
  imports: [EmailModule],
  providers: [EmailProcessor, EmailBranding, MailTransport],
})
export class EmailWorkerModule {}

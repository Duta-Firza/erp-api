import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { createTransport, type SMTPSentMessageInfo, type Transporter } from 'nodemailer';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';

export interface OutgoingMail {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly attachments?: readonly {
    readonly filename: string;
    readonly content: Buffer;
    readonly contentType: string;
    readonly cid: string;
  }[];
}

/**
 * The worker's one SMTP transport (nodemailer), built from the `SMTP_*` config. Messages never read
 * local files or URLs: attachments are passed as buffers.
 */
@Injectable()
export class MailTransport implements OnApplicationShutdown {
  private readonly transporter: Transporter<SMTPSentMessageInfo>;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.transporter = createTransport(
      {
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        ...(env.SMTP_USER === undefined || env.SMTP_PASSWORD === undefined
          ? {}
          : { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } }),
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 30_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      },
      { from: env.MAIL_FROM },
    );
  }

  async send(mail: OutgoingMail): Promise<SMTPSentMessageInfo> {
    return this.transporter.sendMail({
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      ...(mail.attachments === undefined ? {} : { attachments: [...mail.attachments] }),
    });
  }

  /**
   * Connects and authenticates without sending (nodemailer `verify()`), for the worker's SMTP check
   * on "Status sistem" (OPS-04). Rejects when the server cannot be reached or refuses the login.
   */
  async verify(): Promise<void> {
    await this.transporter.verify();
  }

  onApplicationShutdown(): void {
    this.transporter.close();
  }
}

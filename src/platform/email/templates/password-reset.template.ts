import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

interface Copy {
  readonly subject: string;
  readonly greeting: (fullName: string) => string;
  readonly body: string;
  readonly action: string;
  readonly expiry: (minutes: number) => string;
  readonly ignore: string;
}

const COPY = {
  id: {
    subject: 'Atur ulang kata sandi Anda',
    greeting: (fullName) => `Halo ${fullName},`,
    body: 'Kami menerima permintaan untuk mengatur ulang kata sandi akun ERP Anda. Klik tombol di bawah untuk membuat kata sandi baru.',
    action: 'Buat kata sandi baru',
    expiry: (minutes) =>
      `Tautan ini berlaku selama ${minutes} menit dan hanya dapat digunakan sekali.`,
    ignore:
      'Jika Anda tidak meminta pengaturan ulang kata sandi, abaikan email ini. Kata sandi Anda tidak akan berubah.',
  },
  en: {
    subject: 'Reset your password',
    greeting: (fullName) => `Hello ${fullName},`,
    body: 'We received a request to reset the password of your ERP account. Click the button below to choose a new password.',
    action: 'Choose a new password',
    expiry: (minutes) => `This link works for ${minutes} minutes and can be used once.`,
    ignore:
      'If you did not ask to reset your password, ignore this email. Your password will not change.',
  },
} as const satisfies Record<Locale, Copy>;

/**
 * IAM-02: the reset link `<APP_ORIGIN>/reset-password#token=…`. The token is only in the fragment,
 * so it never reaches a server log.
 */
export const passwordResetTemplate = defineEmailTemplate({
  schema: z.strictObject({
    fullName: z.string().min(1).max(120),
    token: z.string().min(1).max(256),
    expiresInMinutes: z.number().int().positive(),
  }),
  content: (data, context) => {
    const copy = COPY[context.locale];
    return {
      subject: copy.subject,
      heading: copy.subject,
      paragraphs: [copy.greeting(data.fullName), copy.body],
      action: {
        label: copy.action,
        url: appUrl(context.appOrigin, '/reset-password', { token: data.token }),
      },
      notes: [copy.expiry(data.expiresInMinutes), copy.ignore],
    };
  },
});

import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { PRODUCT_NAME } from '../../branding/product';
import { appUrl } from './html';
import { greeting } from './layout';
import { defineEmailTemplate } from './template';

interface Copy {
  readonly subject: string;
  readonly body: string;
  readonly action: string;
  readonly expiry: (minutes: number) => string;
  readonly ignore: string;
}

const COPY = {
  id: {
    subject: 'Atur ulang kata sandimu',
    body: `Kami menerima permintaan untuk mengatur ulang kata sandi akun ${PRODUCT_NAME}-mu. Klik tombol di bawah untuk membuat kata sandi baru.`,
    action: 'Buat kata sandi baru',
    expiry: (minutes) => `Tautan ini berlaku ${minutes} menit dan hanya bisa dipakai sekali.`,
    ignore:
      'Kalau kamu tidak meminta pengaturan ulang kata sandi, abaikan saja email ini. Kata sandimu tidak akan berubah.',
  },
  en: {
    subject: 'Reset your password',
    body: `We received a request to reset the password of your ${PRODUCT_NAME} account. Click the button below to choose a new password.`,
    action: 'Choose a new password',
    expiry: (minutes) => `This link works for ${minutes} minutes and can only be used once.`,
    ignore:
      "If you didn't ask to reset your password, you can ignore this email. Your password won't change.",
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
      paragraphs: [greeting(context.locale, data.fullName), copy.body],
      action: {
        label: copy.action,
        url: appUrl(context.appOrigin, '/reset-password', { token: data.token }),
      },
      notes: [copy.expiry(data.expiresInMinutes), copy.ignore],
    };
  },
});

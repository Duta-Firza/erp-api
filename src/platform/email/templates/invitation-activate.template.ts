import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

interface Copy {
  readonly subject: (companyName: string) => string;
  readonly greeting: (fullName: string) => string;
  readonly body: (companyName: string, groupName: string) => string;
  readonly action: string;
  readonly expiry: (days: number) => string;
  readonly ignore: string;
}

const COPY = {
  id: {
    subject: (companyName) => `Anda diundang ke ${companyName}`,
    greeting: (fullName) => `Halo ${fullName},`,
    body: (companyName, groupName) =>
      `${companyName} mengundang Anda untuk menggunakan ERP ${groupName}. Aktifkan akun Anda dengan membuat kata sandi.`,
    action: 'Aktifkan akun',
    expiry: (days) => `Tautan ini berlaku selama ${days} hari dan hanya dapat digunakan sekali.`,
    ignore: 'Jika Anda merasa tidak seharusnya menerima undangan ini, abaikan email ini.',
  },
  en: {
    subject: (companyName) => `You are invited to ${companyName}`,
    greeting: (fullName) => `Hello ${fullName},`,
    body: (companyName, groupName) =>
      `${companyName} invites you to use the ${groupName} ERP. Activate your account by choosing a password.`,
    action: 'Activate account',
    expiry: (days) => `This link works for ${days} days and can be used once.`,
    ignore: 'If you did not expect this invitation, ignore this email.',
  },
} as const satisfies Record<Locale, Copy>;

/**
 * IAM-03: an invitation for an account without a password. The activation link
 * `<APP_ORIGIN>/activate#token=…` carries the token in the fragment only.
 */
export const invitationActivateTemplate = defineEmailTemplate({
  schema: z.strictObject({
    fullName: z.string().min(1).max(120),
    companyName: z.string().min(1).max(60),
    token: z.string().min(1).max(256),
    expiresInDays: z.number().int().positive(),
  }),
  content: (data, context) => {
    const copy = COPY[context.locale];
    return {
      subject: copy.subject(data.companyName),
      heading: copy.subject(data.companyName),
      paragraphs: [copy.greeting(data.fullName), copy.body(data.companyName, context.groupName)],
      action: {
        label: copy.action,
        url: appUrl(context.appOrigin, '/activate', { token: data.token }),
      },
      notes: [copy.expiry(data.expiresInDays), copy.ignore],
    };
  },
});

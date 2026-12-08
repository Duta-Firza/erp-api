import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { PRODUCT_NAME } from '../../branding/product';
import { appUrl } from './html';
import { greeting } from './layout';
import { defineEmailTemplate } from './template';

interface Copy {
  readonly subject: (companyName: string) => string;
  readonly body: (companyName: string, groupName: string) => string;
  readonly action: string;
  readonly expiry: (days: number) => string;
  readonly ignore: string;
}

const COPY = {
  id: {
    subject: (companyName) => `Kamu diundang ke ${companyName}`,
    body: (companyName, groupName) =>
      `${companyName} mengundangmu untuk memakai ${PRODUCT_NAME}, platform kerja ${groupName}. Yuk, aktifkan akunmu dengan membuat kata sandi.`,
    action: 'Aktifkan akun',
    expiry: (days) => `Tautan ini berlaku ${days} hari dan hanya bisa dipakai sekali.`,
    ignore: 'Kalau kamu merasa tidak seharusnya menerima undangan ini, abaikan saja email ini.',
  },
  en: {
    subject: (companyName) => `You're invited to ${companyName}`,
    body: (companyName, groupName) =>
      `${companyName} has invited you to ${PRODUCT_NAME}, the work platform of ${groupName}. Activate your account by choosing a password.`,
    action: 'Activate account',
    expiry: (days) => `This link works for ${days} days and can only be used once.`,
    ignore: "If you weren't expecting this invitation, you can ignore this email.",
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
      paragraphs: [
        greeting(context.locale, data.fullName),
        copy.body(data.companyName, context.groupName),
      ],
      action: {
        label: copy.action,
        url: appUrl(context.appOrigin, '/activate', { token: data.token }),
      },
      notes: [copy.expiry(data.expiresInDays), copy.ignore],
    };
  },
});

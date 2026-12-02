import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

interface Copy {
  readonly subject: (companyName: string) => string;
  readonly greeting: (fullName: string) => string;
  readonly body: (companyName: string) => string;
  readonly action: string;
  readonly forgot: string;
}

const COPY = {
  id: {
    subject: (companyName) => `Anda ditambahkan ke ${companyName}`,
    greeting: (fullName) => `Halo ${fullName},`,
    body: (companyName) =>
      `Anda sekarang terdaftar di ${companyName}. Masuk dengan akun ERP Anda yang sudah ada, lalu pilih ${companyName} di pengalih perusahaan.`,
    action: 'Masuk',
    forgot: 'Jika Anda lupa kata sandi, gunakan "Lupa kata sandi" di halaman masuk.',
  },
  en: {
    subject: (companyName) => `You were added to ${companyName}`,
    greeting: (fullName) => `Hello ${fullName},`,
    body: (companyName) =>
      `You can now use ${companyName}. Sign in with your existing ERP account, then choose ${companyName} in the company switcher.`,
    action: 'Sign in',
    forgot: 'If you forgot your password, use "Forgot password" on the sign-in page.',
  },
} as const satisfies Record<Locale, Copy>;

/** IAM-03: the account already has a password, so the person is only told about the company. */
export const invitationAddedTemplate = defineEmailTemplate({
  schema: z.strictObject({
    fullName: z.string().min(1).max(120),
    companyName: z.string().min(1).max(60),
  }),
  content: (data, context) => {
    const copy = COPY[context.locale];
    return {
      subject: copy.subject(data.companyName),
      heading: copy.subject(data.companyName),
      paragraphs: [copy.greeting(data.fullName), copy.body(data.companyName)],
      action: { label: copy.action, url: appUrl(context.appOrigin, '/login') },
      notes: [copy.forgot],
    };
  },
});

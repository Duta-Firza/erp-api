import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { PRODUCT_NAME } from '../../branding/product';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

const COPY = {
  id: {
    subject: (groupName: string) => `Email uji dari ${groupName}`,
    heading: 'Pengaturan email sudah berfungsi',
    body: `Email ini dikirim dengan perintah email:test untuk memeriksa pengaturan email ${PRODUCT_NAME}. Kamu tidak perlu melakukan apa pun.`,
    action: `Buka ${PRODUCT_NAME}`,
  },
  en: {
    subject: (groupName: string) => `Test email from ${groupName}`,
    heading: 'Email settings are working',
    body: `This email was sent with the email:test command to check the ${PRODUCT_NAME} email settings. You don't need to do anything.`,
    action: `Open ${PRODUCT_NAME}`,
  },
} as const satisfies Record<
  Locale,
  { subject: (groupName: string) => string; heading: string; body: string; action: string }
>;

/** `pnpm cli email:test` (PLT-03): checks the SMTP settings end to end. */
export const emailTestTemplate = defineEmailTemplate({
  schema: z.strictObject({}),
  content: (_data, context) => {
    const copy = COPY[context.locale];
    return {
      subject: copy.subject(context.groupName),
      heading: copy.heading,
      paragraphs: [copy.body],
      action: { label: copy.action, url: appUrl(context.appOrigin, '/') },
    };
  },
});

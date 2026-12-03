import { z } from 'zod';
import type { Locale } from '../../../db/schema';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

const COPY = {
  id: {
    action: 'Buka di aplikasi',
    settings:
      'Anda menerima email ini karena notifikasi email aktif. Ubah di Akun saya → Notifikasi.',
  },
  en: {
    action: 'Open in the app',
    settings:
      'You get this email because email notifications are on. Change them in My account → Notifications.',
  },
} as const satisfies Record<Locale, { action: string; settings: string }>;

/**
 * PLT-04: the email of a notification type without a template of its own. Title, text and link are
 * the type's `public` rendering in the recipient's language, so they carry none of the private
 * details (reasons, leave types, balances, places).
 */
export const notificationTemplate = defineEmailTemplate({
  schema: z.strictObject({
    title: z.string().min(1).max(200),
    body: z.string().max(1000),
    /** An absolute web path inside the app, for example `/df/approvals/<id>`. */
    path: z.string().regex(/^\/(?!\/)[^\s]*$/),
  }),
  content: (data, context) => {
    const copy = COPY[context.locale];
    return {
      subject: data.title,
      heading: data.title,
      paragraphs: data.body === '' ? [] : [data.body],
      action: { label: copy.action, url: appUrl(context.appOrigin, data.path) },
      notes: [copy.settings],
    };
  },
});

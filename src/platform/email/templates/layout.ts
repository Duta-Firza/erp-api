import type { Locale } from '../../../db/schema';
import { PRODUCT_FULL_NAME } from '../../branding/product';
import { escapeHtml } from './html';
import type { EmailContent, EmailRenderContext, RenderedEmail } from './template';

/**
 * The layout's copy, in the friendly professional voice (BRD-02, "kamu" in Indonesian). The footer
 * names the product in full.
 */
const COPY = {
  id: {
    greeting: (fullName: string) => `Halo ${fullName},`,
    linkHint: 'Kalau tombolnya tidak berfungsi, salin dan buka tautan ini di browser:',
    footer: (groupName: string) =>
      `Email ini dikirim otomatis oleh ${groupName} melalui ${PRODUCT_FULL_NAME}, jadi tidak perlu dibalas.`,
  },
  en: {
    greeting: (fullName: string) => `Hi ${fullName},`,
    linkHint: "If the button doesn't work, copy this link into your browser:",
    footer: (groupName: string) =>
      `This email was sent automatically by ${groupName} through ${PRODUCT_FULL_NAME}, so there's no need to reply.`,
  },
} as const satisfies Record<
  Locale,
  {
    greeting: (fullName: string) => string;
    linkHint: string;
    footer: (groupName: string) => string;
  }
>;

const FONT = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
const TEXT_COLOR = 'color:#18181b;';
const MUTED_COLOR = 'color:#52525b;';
/** BILO Navy (BRD-01): the button and link colour. White on it is about 13:1. */
const ACCENT = '#102D68';

/** The opening line of a personal email: "Halo Ayu," or "Hi Ayu,". */
export function greeting(locale: Locale, fullName: string): string {
  return COPY[locale].greeting(fullName);
}

/**
 * The shared layout of every email (PLT-03): the group name (and logo, inline, when there is one) on
 * top, the content, and a footer. Renders the HTML part with escaped values and inline styles, and
 * a plain-text part with the same content.
 */
export function renderLayout(content: EmailContent, context: EmailRenderContext): RenderedEmail {
  const copy = COPY[context.locale];
  const groupName = escapeHtml(context.groupName);
  const brand =
    context.logoCid === null
      ? groupName
      : `<img src="cid:${escapeHtml(context.logoCid)}" alt="" height="32" style="height:32px;width:auto;vertical-align:middle;margin-right:8px;border:0;">${groupName}`;
  const paragraphs = content.paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 16px;${FONT}font-size:15px;line-height:1.6;${TEXT_COLOR}">${escapeHtml(paragraph)}</p>`,
    )
    .join('');
  const action =
    content.action === undefined
      ? ''
      : `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px;"><tr><td style="border-radius:6px;background:${ACCENT};"><a href="${escapeHtml(content.action.url)}" style="display:inline-block;padding:12px 20px;${FONT}font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(content.action.label)}</a></td></tr></table>` +
        `<p style="margin:0 0 16px;${FONT}font-size:13px;line-height:1.5;${MUTED_COLOR}">${escapeHtml(copy.linkHint)}<br><a href="${escapeHtml(content.action.url)}" style="color:${ACCENT};word-break:break-all;">${escapeHtml(content.action.url)}</a></p>`;
  const notes = (content.notes ?? [])
    .map(
      (note) =>
        `<p style="margin:0 0 8px;${FONT}font-size:13px;line-height:1.5;${MUTED_COLOR}">${escapeHtml(note)}</p>`,
    )
    .join('');

  const html = [
    '<!doctype html>',
    `<html lang="${context.locale}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(content.subject)}</title></head>`,
    '<body style="margin:0;padding:0;background:#f4f4f5;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;"><tr><td align="center" style="padding:24px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;">',
    `<tr><td style="padding:24px 24px 0;${FONT}font-size:16px;font-weight:600;${TEXT_COLOR}">${brand}</td></tr>`,
    `<tr><td style="padding:16px 24px 24px;"><h1 style="margin:0 0 16px;${FONT}font-size:20px;line-height:1.4;${TEXT_COLOR}">${escapeHtml(content.heading)}</h1>${paragraphs}${action}${notes}</td></tr>`,
    '</table>',
    `<p style="max-width:560px;margin:16px auto 0;${FONT}font-size:12px;line-height:1.5;${MUTED_COLOR}">${escapeHtml(copy.footer(context.groupName))}</p>`,
    '</td></tr></table>',
    '</body></html>',
  ].join('\n');

  const text = [
    context.groupName,
    '',
    content.heading,
    '',
    ...content.paragraphs.flatMap((paragraph) => [paragraph, '']),
    ...(content.action === undefined ? [] : [`${content.action.label}:`, content.action.url, '']),
    ...(content.notes ?? []).flatMap((note) => [note, '']),
    '--',
    copy.footer(context.groupName),
    '',
  ].join('\n');

  return { subject: content.subject, html, text };
}

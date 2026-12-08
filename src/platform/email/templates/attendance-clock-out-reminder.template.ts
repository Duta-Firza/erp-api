import { z } from 'zod';
import { type Locale, TIMEZONES, type Timezone } from '../../../db/schema';
import { PRODUCT_NAME } from '../../branding/product';
import { appUrl } from './html';
import { greeting } from './layout';
import { defineEmailTemplate } from './template';

const ZONE_LABELS: Readonly<Record<Timezone, string>> = {
  'Asia/Jakarta': 'WIB',
  'Asia/Makassar': 'WITA',
  'Asia/Jayapura': 'WIT',
};

interface Copy {
  readonly subject: string;
  readonly clockedIn: (date: string, time: string, place: string | null) => string;
  readonly body: string;
  readonly action: string;
  readonly done: string;
  readonly dateLocale: string;
}

const COPY = {
  id: {
    subject: 'Kamu belum absen pulang',
    clockedIn: (date, time, place) =>
      `Kamu absen masuk pada ${date} pukul ${time}${place === null ? '' : ` di ${place}`}, tapi belum absen pulang.`,
    body: `Kalau kamu sudah selesai bekerja, buka ${PRODUCT_NAME} dan absen pulang supaya hari kerjamu tercatat dengan benar.`,
    action: 'Absen pulang',
    done: 'Kalau kamu masih bekerja, abaikan saja email ini. Pengingat ini hanya dikirim sekali untuk hari itu.',
    dateLocale: 'id-ID',
  },
  en: {
    subject: "You haven't clocked out yet",
    clockedIn: (date, time, place) =>
      `You clocked in on ${date} at ${time}${place === null ? '' : ` at ${place}`}, but haven't clocked out yet.`,
    body: `If you've finished work, open ${PRODUCT_NAME} and clock out so your day is recorded correctly.`,
    action: 'Clock out',
    done: "If you're still working, you can ignore this email. This reminder is sent only once for that day.",
    dateLocale: 'en-GB',
  },
} as const satisfies Record<Locale, Copy>;

/** "Senin, 16 November 2026" or "Monday, 16 November 2026" for a `YYYY-MM-DD` date. */
function longDate(date: string, locale: string): string {
  const [year = 1970, month = 1, day = 1] = date.split('-').map(Number);
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * ATT-11: the clock-out reminder, sent once for a day whose clock-in is still open some time after
 * the expected end. It says when and where the person clocked in and links to the company's Home.
 */
export const attendanceClockOutReminderTemplate = defineEmailTemplate({
  schema: z.strictObject({
    fullName: z.string().min(1).max(120),
    companyCode: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/),
    /** The attendance day, `YYYY-MM-DD`. */
    date: z.iso.date(),
    /** The local clock-in time, `HH:mm`. */
    clockInTime: z.string().regex(/^\d{2}:\d{2}$/),
    timezone: z.enum(TIMEZONES),
    /** The work location's name, or the address; null when unknown. */
    place: z.string().min(1).max(500).nullable(),
  }),
  content: (data, context) => {
    const copy = COPY[context.locale];
    const time = `${data.clockInTime} ${ZONE_LABELS[data.timezone]}`;
    return {
      subject: copy.subject,
      heading: copy.subject,
      paragraphs: [
        greeting(context.locale, data.fullName),
        copy.clockedIn(longDate(data.date, copy.dateLocale), time, data.place),
        copy.body,
      ],
      action: {
        label: copy.action,
        url: appUrl(context.appOrigin, `/${data.companyCode.toLowerCase()}`),
      },
      notes: [copy.done],
    };
  },
});

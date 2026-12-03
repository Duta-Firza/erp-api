import { z } from 'zod';
import { type Locale, TIMEZONES, type Timezone } from '../../../db/schema';
import { appUrl } from './html';
import { defineEmailTemplate } from './template';

const ZONE_LABELS: Readonly<Record<Timezone, string>> = {
  'Asia/Jakarta': 'WIB',
  'Asia/Makassar': 'WITA',
  'Asia/Jayapura': 'WIT',
};

interface Copy {
  readonly subject: string;
  readonly greeting: (fullName: string) => string;
  readonly clockedIn: (date: string, time: string, place: string | null) => string;
  readonly body: string;
  readonly action: string;
  readonly done: string;
  readonly dateLocale: string;
}

const COPY = {
  id: {
    subject: 'Anda belum absen pulang',
    greeting: (fullName) => `Halo ${fullName},`,
    clockedIn: (date, time, place) =>
      `Anda absen masuk pada ${date} pukul ${time}${place === null ? '' : ` di ${place}`}, dan belum absen pulang.`,
    body: 'Jika Anda sudah selesai bekerja, buka ERP dan lakukan absen pulang agar hari Anda tercatat dengan benar.',
    action: 'Absen pulang',
    done: 'Jika Anda masih bekerja, abaikan email ini. Pengingat ini hanya dikirim sekali untuk hari tersebut.',
    dateLocale: 'id-ID',
  },
  en: {
    subject: 'You have not clocked out yet',
    greeting: (fullName) => `Hello ${fullName},`,
    clockedIn: (date, time, place) =>
      `You clocked in on ${date} at ${time}${place === null ? '' : ` at ${place}`}, and have not clocked out yet.`,
    body: 'If you have finished work, open the ERP and clock out so that your day is recorded correctly.',
    action: 'Clock out',
    done: 'If you are still working, ignore this email. This reminder is sent only once for that day.',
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
        copy.greeting(data.fullName),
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

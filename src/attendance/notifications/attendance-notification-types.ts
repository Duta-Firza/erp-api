import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { TIMEZONES, type Timezone } from '../../db/schema';
import { formatDate } from '../../platform/notifications/notification-links';
import {
  defineNotificationType,
  NotificationTypes,
  REMINDER_PUSH_TTL_SECONDS,
} from '../../platform/notifications/notification-types';

const ZONE_LABELS: Readonly<Record<Timezone, string>> = {
  'Asia/Jakarta': 'WIB',
  'Asia/Makassar': 'WITA',
  'Asia/Jayapura': 'WIT',
};

export const clockOutReminderPayloadSchema = z.strictObject({
  /** The attendance day, `YYYY-MM-DD`. */
  date: z.iso.date(),
  /** The local clock-in time, `HH:mm`. */
  clockInTime: z.string().regex(/^\d{2}:\d{2}$/),
  timezone: z.enum(TIMEZONES),
  /** The work location or address: only in the app and the email template of ATT-11. */
  place: z.string().min(1).max(500).nullable(),
});

/**
 * ATT-11 on PLT-04: the missing clock-out reminder, in the app, by push and by email by default.
 * Its email keeps the `attendance_clock_out_reminder` template. Push carries no place.
 */
export const clockOutReminderType = defineNotificationType({
  type: 'attendance.clock_out_reminder',
  category: 'attendance',
  inApp: true,
  email: true,
  push: true,
  ttlSeconds: REMINDER_PUSH_TTL_SECONDS,
  schema: clockOutReminderPayloadSchema,
  render: (locale, payload, variant) => {
    const time = `${payload.clockInTime} ${ZONE_LABELS[payload.timezone]}`;
    const date = formatDate(payload.date, locale);
    const place = variant === 'full' && payload.place !== null ? payload.place : null;
    return locale === 'en'
      ? {
          title: "You haven't clocked out yet",
          body: `You clocked in on ${date} at ${time}${place === null ? '' : ` at ${place}`}. Don't forget to clock out when you finish work.`,
          path: '',
        }
      : {
          title: 'Kamu belum absen pulang',
          body: `Kamu absen masuk pada ${date} pukul ${time}${place === null ? '' : ` di ${place}`}. Jangan lupa absen pulang setelah selesai bekerja, ya.`,
          path: '',
        };
  },
  tag: (payload) => `attendance.clock_out_reminder:${payload.date}`,
  emailTemplate: {
    template: 'attendance_clock_out_reminder',
    data: (payload, context) => ({
      fullName: context.user.fullName,
      // A placeholder company code (not the product name) for a company that can no longer be
      // found: the link then opens the web app's "company unavailable" page.
      companyCode: context.company?.code ?? 'ERP',
      date: payload.date,
      clockInTime: payload.clockInTime,
      timezone: payload.timezone,
      place: payload.place,
    }),
  },
});

export const correctionAppliedPayloadSchema = z.strictObject({
  correctionId: z.uuid(),
  /** The corrected attendance day, `YYYY-MM-DD`. */
  date: z.iso.date(),
});

/**
 * ATT-12: HR applied a correction to the employee's attendance. In the app only by default; the
 * text names the date, never the changes or the HR note.
 */
export const correctionAppliedType = defineNotificationType<
  z.infer<typeof correctionAppliedPayloadSchema>
>({
  type: 'attendance.correction.applied',
  category: 'attendance',
  inApp: true,
  email: false,
  push: false,
  schema: correctionAppliedPayloadSchema,
  render: (locale, payload) => {
    const date = formatDate(payload.date, locale);
    const path = `attendance/corrections/${payload.correctionId}`;
    return locale === 'en'
      ? {
          title: 'Attendance corrected',
          body: `HR has corrected your attendance on ${date}.`,
          path,
        }
      : {
          title: 'Absensi dikoreksi',
          body: `HR sudah mengoreksi absensimu pada ${date}.`,
          path,
        };
  },
  tag: (payload) => `attendance.correction:${payload.correctionId}`,
});

/** Registers the attendance notification types (ATT-11, ATT-12) at startup. */
@Injectable()
export class AttendanceNotificationTypes implements OnModuleInit {
  constructor(private readonly types: NotificationTypes) {}

  onModuleInit(): void {
    this.types.register(clockOutReminderType, correctionAppliedType);
  }
}

import { z } from 'zod';
import { formatDateRange } from '../../platform/notifications/notification-links';
import { defineNotificationType } from '../../platform/notifications/notification-types';

const rangePayload = {
  requestId: z.uuid(),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
};

const handoverPayload = z.strictObject({ ...rangePayload, requesterName: z.string().max(120) });

/** LEV-05: the handover person of an approved leave. In the app only by default. */
export const leaveHandoverAssignedType = defineNotificationType<z.infer<typeof handoverPayload>>({
  type: 'leave.handover.assigned',
  category: 'leave',
  inApp: true,
  email: false,
  push: false,
  schema: handoverPayload,
  render: (locale, payload) => {
    const dates = formatDateRange(payload.startDate, payload.endDate, locale);
    return locale === 'en'
      ? {
          title: "You're covering",
          body: `You're covering for ${payload.requesterName} on ${dates}.`,
          path: 'leave',
        }
      : {
          title: 'Kamu ditunjuk sebagai pengganti',
          body: `Kamu ditunjuk sebagai pengganti ${payload.requesterName} pada ${dates}.`,
          path: 'leave',
        };
  },
});

const recountedPayload = z.strictObject({
  ...rangePayload,
  leaveTypeName: z.string().max(80),
  before: z.number(),
  after: z.number(),
});

/** LEV-05: a holiday or schedule change recounted a leave. The type stays in the app. */
export const leaveRequestRecountedType = defineNotificationType<z.infer<typeof recountedPayload>>({
  type: 'leave.request.recounted',
  category: 'leave',
  inApp: true,
  email: false,
  push: false,
  schema: recountedPayload,
  render: (locale, payload, variant) => {
    const dates = formatDateRange(payload.startDate, payload.endDate, locale);
    const path = `leave/requests/${payload.requestId}`;
    if (variant === 'full') {
      return locale === 'en'
        ? {
            title: 'Leave recounted',
            body: `Your ${payload.leaveTypeName} on ${dates} now counts ${payload.after} days instead of ${payload.before}.`,
            path,
          }
        : {
            title: 'Jumlah hari cuti berubah',
            body: `Cutimu (${payload.leaveTypeName}) pada ${dates} sekarang dihitung ${payload.after} hari, bukan ${payload.before}.`,
            path,
          };
    }
    return locale === 'en'
      ? {
          title: 'Leave recounted',
          body: `Your leave on ${dates} now counts a different number of days after a holiday or schedule change.`,
          path,
        }
      : {
          title: 'Jumlah hari cuti berubah',
          body: `Jumlah hari cutimu pada ${dates} berubah karena ada perubahan hari libur atau jadwal.`,
          path,
        };
  },
  tag: (payload) => `leave:${payload.requestId}`,
});

export const LEAVE_REQUEST_NOTIFICATION_TYPES = [
  leaveHandoverAssignedType,
  leaveRequestRecountedType,
];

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
          title: 'You are covering',
          body: `You cover for ${payload.requesterName} on ${dates}.`,
          path: 'leave',
        }
      : {
          title: 'Anda ditunjuk sebagai pengganti',
          body: `Anda ditunjuk sebagai pengganti ${payload.requesterName} pada ${dates}.`,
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
            body: `${payload.leaveTypeName} Anda pada ${dates} kini ${payload.after} hari, bukan ${payload.before}.`,
            path,
          };
    }
    return locale === 'en'
      ? {
          title: 'Leave recounted',
          body: `The days of your leave on ${dates} changed after a holiday or schedule change.`,
          path,
        }
      : {
          title: 'Jumlah hari cuti berubah',
          body: `Jumlah hari cuti Anda pada ${dates} berubah karena perubahan hari libur atau jadwal.`,
          path,
        };
  },
  tag: (payload) => `leave:${payload.requestId}`,
});

export const LEAVE_REQUEST_NOTIFICATION_TYPES = [
  leaveHandoverAssignedType,
  leaveRequestRecountedType,
];

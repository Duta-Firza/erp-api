import { z } from 'zod';
import { formatDateRange } from '../../platform/notifications/notification-links';
import { defineNotificationType } from '../../platform/notifications/notification-types';

const num = (value: number, locale: 'id' | 'en') =>
  locale === 'id' ? String(value).replace('.', ',') : String(value);

const signed = (value: number, locale: 'id' | 'en') =>
  `${value > 0 ? '+' : '−'}${num(Math.abs(value), locale)}`;

const adjustedPayload = z.strictObject({
  leaveTypeId: z.uuid(),
  leaveTypeName: z.string().max(80),
  days: z.number(),
  periodStart: z.iso.date(),
});

/**
 * LEV-08: HR adjusted a balance (one adjustment, or a fixed-mode bulk grant in the app only). The
 * public text (email) names neither the type nor the days (PLT-04).
 */
export const leaveBalanceAdjustedType = defineNotificationType<z.infer<typeof adjustedPayload>>({
  type: 'leave.balance.adjusted',
  category: 'leave',
  inApp: true,
  email: true,
  push: false,
  schema: adjustedPayload,
  render: (locale, payload, variant) => {
    if (variant === 'full') {
      return locale === 'en'
        ? {
            title: 'Leave balance updated',
            body: `HR adjusted your ${payload.leaveTypeName} balance by ${signed(payload.days, locale)} days.`,
            path: 'leave',
          }
        : {
            title: 'Saldo cuti diperbarui',
            body: `HR menyesuaikan saldo cutimu (${payload.leaveTypeName}) sebesar ${signed(payload.days, locale)} hari.`,
            path: 'leave',
          };
    }
    return locale === 'en'
      ? {
          title: 'Leave balance updated',
          body: 'HR has updated your leave balance.',
          path: 'leave',
        }
      : {
          title: 'Saldo cuti diperbarui',
          body: 'HR sudah memperbarui saldo cutimu.',
          path: 'leave',
        };
  },
});

const requestPayload = z.strictObject({
  requestId: z.uuid(),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  leaveTypeName: z.string().max(80),
});

/** LEV-08: HR recorded leave for the employee, approved at once. */
export const leaveRequestRecordedType = defineNotificationType<z.infer<typeof requestPayload>>({
  type: 'leave.request.recorded',
  category: 'leave',
  inApp: true,
  email: true,
  push: true,
  schema: requestPayload,
  render: (locale, payload, variant) => {
    const dates = formatDateRange(payload.startDate, payload.endDate, locale);
    const path = `leave/requests/${payload.requestId}`;
    if (variant === 'full') {
      return locale === 'en'
        ? {
            title: 'HR recorded your leave',
            body: `HR recorded ${payload.leaveTypeName} for you on ${dates}.`,
            path,
          }
        : {
            title: 'HR mencatat cutimu',
            body: `HR mencatat ${payload.leaveTypeName} untukmu pada ${dates}.`,
            path,
          };
    }
    return locale === 'en'
      ? { title: 'HR recorded your leave', body: `HR recorded leave for you on ${dates}.`, path }
      : {
          title: 'HR mencatat cutimu',
          body: `HR mencatat cuti untukmu pada ${dates}.`,
          path,
        };
  },
  tag: (payload) => `leave:${payload.requestId}`,
});

/** LEV-08: HR cancelled the employee's pending or approved leave. */
export const leaveRequestCancelledByHrType = defineNotificationType<z.infer<typeof requestPayload>>(
  {
    type: 'leave.request.cancelled_by_hr',
    category: 'leave',
    inApp: true,
    email: true,
    push: true,
    schema: requestPayload,
    render: (locale, payload, variant) => {
      const dates = formatDateRange(payload.startDate, payload.endDate, locale);
      const path = `leave/requests/${payload.requestId}`;
      if (variant === 'full') {
        return locale === 'en'
          ? {
              title: 'HR cancelled your leave',
              body: `HR cancelled your ${payload.leaveTypeName} on ${dates}.`,
              path,
            }
          : {
              title: 'HR membatalkan cutimu',
              body: `HR membatalkan cutimu (${payload.leaveTypeName}) pada ${dates}.`,
              path,
            };
      }
      return locale === 'en'
        ? { title: 'HR cancelled your leave', body: `HR cancelled your leave on ${dates}.`, path }
        : {
            title: 'HR membatalkan cutimu',
            body: `HR membatalkan cutimu pada ${dates}.`,
            path,
          };
    },
    tag: (payload) => `leave:${payload.requestId}`,
  },
);

export const LEAVE_ADMIN_NOTIFICATION_TYPES = [
  leaveBalanceAdjustedType,
  leaveRequestRecordedType,
  leaveRequestCancelledByHrType,
];

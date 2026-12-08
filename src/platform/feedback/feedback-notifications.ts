import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { FEEDBACK_CATEGORIES, type FeedbackCategory, type Locale } from '../../db/schema';
import { defineNotificationType, NotificationTypes } from '../notifications/notification-types';

const CATEGORY_LABELS: Readonly<Record<Locale, Readonly<Record<FeedbackCategory, string>>>> = {
  id: { bug: 'Bug', suggestion: 'Saran', question: 'Pertanyaan' },
  en: { bug: 'Bug', suggestion: 'Suggestion', question: 'Question' },
};

const receivedPayload = z.strictObject({
  feedbackId: z.uuid(),
  category: z.enum(FEEDBACK_CATEGORIES),
  reporterName: z.string().min(1).max(200),
});

const resolvedPayload = z.strictObject({
  feedbackId: z.uuid(),
  category: z.enum(FEEDBACK_CATEGORIES),
});

/**
 * A new feedback item, to every active Group Super Admin except its reporter (OPS-06). In the app
 * and by email; never the message text, in any variant.
 */
export const feedbackReceivedType = defineNotificationType<z.infer<typeof receivedPayload>>({
  type: 'feedback.received',
  category: 'feedback',
  inApp: true,
  email: true,
  push: false,
  audience: 'group_super_admin',
  schema: receivedPayload,
  render: (locale, payload) => {
    const label = CATEGORY_LABELS[locale][payload.category];
    return locale === 'en'
      ? {
          title: 'New feedback',
          body: `New feedback (${label}) from ${payload.reporterName}.`,
          path: `/group/feedback/${payload.feedbackId}`,
        }
      : {
          title: 'Masukan baru',
          body: `Masukan baru (${label}) dari ${payload.reporterName}.`,
          path: `/group/feedback/${payload.feedbackId}`,
        };
  },
  tag: (payload) => `feedback.received:${payload.feedbackId}`,
});

/** A reporter's item became "Selesai" for the first time (OPS-06). In the app only by default. */
export const feedbackResolvedType = defineNotificationType<z.infer<typeof resolvedPayload>>({
  type: 'feedback.resolved',
  category: 'feedback',
  inApp: true,
  email: false,
  push: false,
  schema: resolvedPayload,
  render: (locale) =>
    locale === 'en'
      ? {
          title: 'Your feedback was followed up',
          body: "We've followed up on your feedback. Thank you!",
          path: '/help/feedback',
        }
      : {
          title: 'Masukanmu sudah ditindaklanjuti',
          body: 'Masukanmu sudah kami tindak lanjuti. Terima kasih!',
          path: '/help/feedback',
        },
  tag: (payload) => `feedback.resolved:${payload.feedbackId}`,
});

export const FEEDBACK_NOTIFICATION_TYPES = [feedbackReceivedType, feedbackResolvedType];

/** Registers the feedback types in every process that renders or delivers notifications. */
@Injectable()
export class FeedbackNotificationTypes implements OnModuleInit {
  constructor(private readonly types: NotificationTypes) {}

  onModuleInit(): void {
    this.types.register(...FEEDBACK_NOTIFICATION_TYPES);
  }
}

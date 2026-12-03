import type { z } from 'zod';
import { attendanceClockOutReminderTemplate } from './attendance-clock-out-reminder.template';
import { emailTestTemplate } from './email-test.template';
import { invitationActivateTemplate } from './invitation-activate.template';
import { invitationAddedTemplate } from './invitation-added.template';
import { notificationTemplate } from './notification.template';
import { passwordResetTemplate } from './password-reset.template';

/**
 * Every transactional email, by the name used in jobs. Each feature adds its own templates here
 * (password reset in IAM-02, invitations in IAM-03, the clock-out reminder in ATT-11, the
 * generic notification email in PLT-04).
 */
export const EMAIL_TEMPLATES = {
  email_test: emailTestTemplate,
  password_reset: passwordResetTemplate,
  invitation_activate: invitationActivateTemplate,
  invitation_added: invitationAddedTemplate,
  attendance_clock_out_reminder: attendanceClockOutReminderTemplate,
  notification: notificationTemplate,
} as const;

export type EmailTemplateName = keyof typeof EMAIL_TEMPLATES;

/** The data a caller passes for a template. */
export type EmailTemplateData<TName extends EmailTemplateName> = z.input<
  (typeof EMAIL_TEMPLATES)[TName]['schema']
>;

export const EMAIL_TEMPLATE_NAMES = Object.keys(EMAIL_TEMPLATES) as [
  EmailTemplateName,
  ...EmailTemplateName[],
];

export function isEmailTemplateName(value: string): value is EmailTemplateName {
  return Object.hasOwn(EMAIL_TEMPLATES, value);
}

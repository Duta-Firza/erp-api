import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import {
  APPROVAL_REQUEST_TYPES,
  type ApprovalInstanceRow,
  type ApprovalRequestType,
} from '../../db/schema';
import { NotificationService } from '../../platform/notifications/notification.service';
import { formatDateRange } from '../../platform/notifications/notification-links';
import {
  defineNotificationType,
  NotificationTypes,
  REMINDER_PUSH_TTL_SECONDS,
} from '../../platform/notifications/notification-types';
import { ApproverDirectory } from './approver-directory';
import { type ApprovalDescribeContext, ApprovalHandlerRegistry } from './contract';

/** How each request type reads in a sentence, without private details (PLT-04 "Privacy"). */
const REQUEST_NOUNS: Readonly<Record<'id' | 'en', Readonly<Record<ApprovalRequestType, string>>>> =
  {
    id: {
      leave_request: 'cuti',
      leave_cancellation: 'pembatalan cuti',
      attendance_correction: 'koreksi absensi',
      test_request: 'pengajuan uji',
    },
    en: {
      leave_request: 'leave',
      leave_cancellation: 'a leave cancellation',
      attendance_correction: 'an attendance correction',
      test_request: 'a test request',
    },
  };

const periodSchema = z.object({ from: z.iso.date(), to: z.iso.date() }).nullable();

const instancePayload = {
  instanceId: z.uuid(),
  requestType: z.enum(APPROVAL_REQUEST_TYPES),
  requesterName: z.string().min(1).max(120),
  /** The card title from `describe`, in the recipient's language: in the app only. */
  title: z.string().max(200).nullable(),
  period: periodSchema,
  step: z.int().min(1).max(5).nullable(),
  totalSteps: z.int().min(1).max(5),
};

const requestedPayload = z.strictObject(instancePayload);
const decidedPayload = z.strictObject({
  ...instancePayload,
  outcome: z.enum(['approved', 'rejected']),
});
const cancelledPayload = z.strictObject(instancePayload);
const unassignedPayload = z.strictObject({ ...instancePayload, companyCode: z.string() });
const reminderPayload = z.strictObject({ count: z.int().min(1), date: z.iso.date() });

type InstancePayload = z.infer<typeof requestedPayload>;

function what(locale: 'id' | 'en', payload: InstancePayload, variant: 'full' | 'public'): string {
  const noun = REQUEST_NOUNS[locale][payload.requestType];
  const title = variant === 'full' && payload.title !== null ? payload.title : noun;
  const period =
    payload.period === null ? '' : formatDateRange(payload.period.from, payload.period.to, locale);
  if (period === '') {
    return title;
  }
  return locale === 'en' ? `${title} for ${period}` : `${title} untuk ${period}`;
}

const path = (payload: { instanceId: string }) => `approvals/${payload.instanceId}`;
const tag = (payload: { instanceId: string }) => `approval:${payload.instanceId}`;

export const approvalRequestedType = defineNotificationType<z.infer<typeof requestedPayload>>({
  type: 'approval.requested',
  category: 'approvals',
  inApp: true,
  email: true,
  push: true,
  schema: requestedPayload,
  render: (locale, payload, variant) => ({
    title: locale === 'en' ? 'Needs your approval' : 'Perlu persetujuanmu',
    body:
      locale === 'en'
        ? `${payload.requesterName} requested ${what(locale, payload, variant)} and is waiting for your approval.`
        : `${payload.requesterName} mengajukan ${what(locale, payload, variant)} dan menunggu persetujuanmu.`,
    path: path(payload),
  }),
  tag,
});

export const approvalDecidedType = defineNotificationType<z.infer<typeof decidedPayload>>({
  type: 'approval.decided',
  category: 'requests',
  inApp: true,
  email: true,
  push: true,
  schema: decidedPayload,
  render: (locale, payload, variant) => {
    const subject = what(locale, payload, variant);
    if (locale === 'en') {
      return payload.outcome === 'approved'
        ? {
            title: 'Request approved',
            body: `Your request (${subject}) has been approved.`,
            path: path(payload),
          }
        : {
            title: 'Request rejected',
            body: `Your request (${subject}) has been rejected.`,
            path: path(payload),
          };
    }
    return payload.outcome === 'approved'
      ? {
          title: 'Pengajuan disetujui',
          body: `Pengajuanmu (${subject}) sudah disetujui.`,
          path: path(payload),
        }
      : {
          title: 'Pengajuan ditolak',
          body: `Pengajuanmu (${subject}) ditolak.`,
          path: path(payload),
        };
  },
  tag,
});

export const approvalCancelledType = defineNotificationType<z.infer<typeof cancelledPayload>>({
  type: 'approval.cancelled',
  category: 'approvals',
  inApp: true,
  email: false,
  push: false,
  schema: cancelledPayload,
  render: (locale, payload, variant) => ({
    title: locale === 'en' ? 'Request cancelled' : 'Pengajuan dibatalkan',
    body:
      locale === 'en'
        ? `${payload.requesterName}'s request (${what(locale, payload, variant)}) no longer needs your approval.`
        : `Pengajuan ${what(locale, payload, variant)} dari ${payload.requesterName} sudah tidak memerlukan persetujuanmu.`,
    path: path(payload),
  }),
  tag,
});

export const approvalUnassignedType = defineNotificationType<z.infer<typeof unassignedPayload>>({
  type: 'approval.unassigned',
  category: 'approvals',
  inApp: true,
  email: true,
  push: true,
  audience: 'group_super_admin',
  schema: unassignedPayload,
  render: (locale, payload, variant) => ({
    title: locale === 'en' ? 'Request without an approver' : 'Pengajuan tanpa penyetuju',
    body:
      locale === 'en'
        ? `Nobody in ${payload.companyCode} can approve ${payload.requesterName}'s request (${what(locale, payload, variant)}) yet. Assign an approver so it can move forward.`
        : `Belum ada yang bisa menyetujui pengajuan ${what(locale, payload, variant)} dari ${payload.requesterName} di ${payload.companyCode}. Tugaskan penyetuju agar pengajuan ini bisa diproses.`,
    path: path(payload),
  }),
  tag,
});

export const approvalReminderType = defineNotificationType<z.infer<typeof reminderPayload>>({
  type: 'approval.reminder',
  category: 'approvals',
  inApp: false,
  email: true,
  push: true,
  ttlSeconds: REMINDER_PUSH_TTL_SECONDS,
  schema: reminderPayload,
  render: (locale, payload) => ({
    title: locale === 'en' ? 'Still waiting for your approval' : 'Masih menunggu persetujuanmu',
    body:
      locale === 'en'
        ? `${payload.count} ${payload.count === 1 ? 'request has' : 'requests have'} been waiting for your approval for more than 24 hours.`
        : `Ada ${payload.count} pengajuan yang sudah menunggu persetujuanmu lebih dari 24 jam.`,
    path: 'approvals',
  }),
  tag: (payload) => `approval.reminder:${payload.date}`,
});

export const APPROVAL_NOTIFICATION_TYPES = [
  approvalRequestedType,
  approvalDecidedType,
  approvalCancelledType,
  approvalUnassignedType,
  approvalReminderType,
];

/**
 * Sends the engine's notifications (APR-01) in the decision's transaction. Payloads carry the card
 * title and period from the handler's `describe`, in each recipient's language; push and email show
 * only the generic request noun and dates.
 */
@Injectable()
export class ApprovalNotifier implements OnModuleInit {
  private readonly logger = new Logger(ApprovalNotifier.name);

  constructor(
    private readonly types: NotificationTypes,
    private readonly notifications: NotificationService,
    private readonly registry: ApprovalHandlerRegistry,
    private readonly directory: ApproverDirectory,
  ) {}

  onModuleInit(): void {
    this.types.register(...APPROVAL_NOTIFICATION_TYPES);
  }

  async requested(instance: ApprovalInstanceRow, userIds: readonly string[]): Promise<void> {
    await this.send(instance, userIds, 'approver', (base) => ({
      type: 'approval.requested',
      payload: base,
    }));
  }

  async decided(instance: ApprovalInstanceRow, outcome: 'approved' | 'rejected'): Promise<void> {
    await this.send(instance, [instance.requesterUserId], 'requester', (base) => ({
      type: 'approval.decided',
      payload: { ...base, outcome },
    }));
  }

  async cancelled(instance: ApprovalInstanceRow, userIds: readonly string[]): Promise<void> {
    await this.send(instance, userIds, 'approver', (base) => ({
      type: 'approval.cancelled',
      payload: base,
    }));
  }

  async unassigned(instance: ApprovalInstanceRow, companyCode: string): Promise<void> {
    const admins = await this.directory.superAdmins();
    await this.send(instance, admins, 'admin', (base) => ({
      type: 'approval.unassigned',
      payload: { ...base, companyCode },
    }));
  }

  async reminder(companyId: string, userId: string, count: number, date: string): Promise<void> {
    await this.notifications.notify({
      userId,
      companyId,
      type: 'approval.reminder',
      payload: { count, date },
      dedupeKey: `${companyId}:${date}`,
    });
  }

  private async send(
    instance: ApprovalInstanceRow,
    userIds: readonly string[],
    relation: ApprovalDescribeContext['viewer']['relation'],
    build: (base: InstancePayload) => { type: string; payload: Record<string, unknown> },
  ): Promise<void> {
    const recipients = [...new Set(userIds)];
    if (recipients.length === 0) {
      return;
    }
    const people = await this.directory.people([...recipients, instance.requesterUserId]);
    const requesterName = people.get(instance.requesterUserId)?.fullName ?? '—';
    const byLocale = new Map<'id' | 'en', string[]>();
    for (const userId of recipients) {
      const locale = people.get(userId)?.locale ?? 'id';
      byLocale.set(locale, [...(byLocale.get(locale) ?? []), userId]);
    }
    for (const [locale, group] of byLocale) {
      const card = await this.card(instance, locale, group[0] ?? '', relation);
      const base: InstancePayload = {
        instanceId: instance.id,
        requestType: instance.requestType,
        requesterName,
        title: card?.title.slice(0, 200) ?? null,
        period: card?.period ?? null,
        step: instance.currentStep,
        totalSteps: instance.steps.length,
      };
      const message = build(base);
      await this.notifications.notifyMany(
        group.map((userId) => ({
          userId,
          companyId: instance.companyId,
          type: message.type,
          payload: message.payload,
        })),
      );
    }
  }

  private async card(
    instance: ApprovalInstanceRow,
    locale: 'id' | 'en',
    viewerId: string,
    relation: ApprovalDescribeContext['viewer']['relation'],
  ) {
    const handler = this.registry.get(instance.requestType);
    if (handler === undefined) {
      return undefined;
    }
    try {
      const cards = await handler.describe(
        { companyId: instance.companyId, locale, viewer: { userId: viewerId, relation } },
        [instance.requestId],
      );
      return cards.get(instance.requestId);
    } catch (error) {
      this.logger.warn(
        `describe failed for ${instance.requestType}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}

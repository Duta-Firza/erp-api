import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { booleanQuerySchema, instantSchema } from '../../common/schemas/common.schemas';
import { NOTIFICATION_CATEGORIES } from '../../db/schema';
import { DEVICE_KINDS } from '../../iam/sessions/user-agent';
import { MAX_ENDPOINT_LENGTH } from './push/endpoint-allowlist';

export const notificationCategorySchema = z
  .enum(NOTIFICATION_CATEGORIES)
  .meta({ id: 'NotificationCategory', description: 'Groups the list icon and the settings.' });

export const notificationSchema = z
  .object({
    id: z.uuid(),
    type: z.string().meta({ description: 'The registered type, for example approval.requested.' }),
    category: notificationCategorySchema,
    title: z.string(),
    body: z.string().meta({ description: 'At most two lines in the list.' }),
    url: z.string().meta({
      description:
        'The web path to open, with the company code for company notifications (`/df/approvals/<id>`).',
    }),
    company: z
      .object({ id: z.uuid(), code: z.string(), displayName: z.string() })
      .nullable()
      .meta({ description: 'The company it is about; null for account-level notifications.' }),
    createdAt: instantSchema,
    readAt: instantSchema.nullable(),
  })
  .meta({ id: 'Notification', description: 'One notification, rendered in the user’s language.' });

export const notificationListQuerySchema = z.strictObject({
  unread: booleanQuerySchema.optional().meta({ description: 'Only unread notifications.' }),
  ...paginationQueryShape,
});

export const unreadCountSchema = z
  .object({ count: z.int().min(0) })
  .meta({ id: 'NotificationUnreadCount' });

export const readAllSchema = z
  .strictObject({
    upTo: instantSchema.meta({
      description: 'The `createdAt` of the newest notification shown. Newer ones stay unread.',
    }),
  })
  .meta({ id: 'MarkAllNotificationsRead' });

export const readAllResultSchema = z
  .object({ updated: z.int().min(0) })
  .meta({ id: 'MarkAllNotificationsReadResult' });

const channelSettingSchema = z
  .object({
    value: z.boolean(),
    default: z.boolean(),
    locked: z.boolean().meta({
      description:
        'Always on and not changeable: show the switch on and disabled ("Selalu dikirim demi ' +
        'keamanan akunmu"). The email of account.security (OPS-05).',
    }),
  })
  .meta({ id: 'NotificationChannelSetting' });

export const notificationPreferenceSchema = z
  .object({
    type: z.string(),
    category: notificationCategorySchema,
    inApp: z.boolean().meta({
      description: 'Whether it appears in the app; always on when it does ("Selalu tampil").',
    }),
    email: channelSettingSchema,
    push: channelSettingSchema,
  })
  .meta({ id: 'NotificationPreference' });

export const notificationPreferenceListSchema = z
  .array(notificationPreferenceSchema)
  .meta({ id: 'NotificationPreferenceList' });

export const updatePreferencesSchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          type: z.string().min(1).max(100),
          email: z.boolean().optional(),
          push: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(50),
  })
  .meta({ id: 'UpdateNotificationPreferences' });

export const pushConfigSchema = z
  .object({
    enabled: z.boolean().meta({ description: 'False when the server has no VAPID keys.' }),
    vapidPublicKey: z.string().nullable().meta({
      description: 'The applicationServerKey to subscribe with (base64url).',
    }),
  })
  .meta({ id: 'PushConfig' });

export const pushSubscriptionInputSchema = z
  .strictObject({
    endpoint: z.string().min(9).max(MAX_ENDPOINT_LENGTH),
    keys: z.strictObject({
      p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/),
      auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}={0,2}$/),
    }),
  })
  .meta({ id: 'PushSubscriptionInput', description: 'The browser’s PushSubscription JSON.' });

export const pushSubscriptionIdSchema = z
  .object({ id: z.uuid() })
  .meta({ id: 'PushSubscriptionId' });

export const pushSubscriptionSchema = z
  .object({
    id: z.uuid(),
    device: z
      .object({ label: z.string().nullable(), kind: z.enum(DEVICE_KINDS) })
      .meta({ id: 'PushSubscriptionDevice' }),
    createdAt: instantSchema,
    lastSuccessAt: instantSchema.nullable(),
    current: z.boolean().meta({ description: 'Registered by this session ("Perangkat ini").' }),
  })
  .meta({ id: 'PushSubscription' });

export const pushSubscriptionListSchema = z
  .array(pushSubscriptionSchema)
  .meta({ id: 'PushSubscriptionList' });

export const idParamSchema = z.strictObject({ id: z.uuid() });

export class NotificationListQueryDto extends createZodDto(notificationListQuerySchema) {}
export class NotificationListDto extends createZodDto(
  paginatedSchema(notificationSchema, 'NotificationList'),
) {}
export class UnreadCountDto extends createZodDto(unreadCountSchema) {}
export class ReadAllDto extends createZodDto(readAllSchema) {}
export class ReadAllResultDto extends createZodDto(readAllResultSchema) {}
export class NotificationPreferenceListDto extends createZodDto(notificationPreferenceListSchema) {}
export class UpdatePreferencesDto extends createZodDto(updatePreferencesSchema) {}
export class PushConfigDto extends createZodDto(pushConfigSchema) {}
export class PushSubscriptionInputDto extends createZodDto(pushSubscriptionInputSchema) {}
export class PushSubscriptionIdDto extends createZodDto(pushSubscriptionIdSchema) {}
export class PushSubscriptionListDto extends createZodDto(pushSubscriptionListSchema) {}
export class NotificationIdParamDto extends createZodDto(idParamSchema) {}

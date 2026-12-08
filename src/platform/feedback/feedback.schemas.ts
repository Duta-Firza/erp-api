import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema, localeSchema } from '../../common/schemas/common.schemas';
import { FEEDBACK_CATEGORIES, FEEDBACK_STATUSES } from '../../db/schema';
import { DEVICE_KINDS } from '../../iam/sessions/user-agent';

export const feedbackCategorySchema = z.enum(FEEDBACK_CATEGORIES).meta({
  id: 'FeedbackCategory',
  description: 'bug (Bug), suggestion (Saran), question (Pertanyaan).',
});
export const feedbackStatusSchema = z
  .enum(FEEDBACK_STATUSES)
  .meta({ id: 'FeedbackStatus', description: 'new (Baru), in_review (Ditinjau), done (Selesai).' });

/** What the browser captures with the form (OPS-06). The user agent comes from the header. */
export const feedbackContextSchema = z
  .strictObject({
    route: z
      .string()
      .min(1)
      .max(300)
      .regex(/^\/[^?#]*$/, { error: 'must be a path, without a query string or fragment' })
      .meta({ description: 'The web path only, for example /df/attendance.' }),
    appVersion: z.string().min(1).max(40),
    appRelease: z.string().min(1).max(40).optional(),
    companyId: z
      .uuid()
      .optional()
      .meta({ description: 'The active company; dropped when the user cannot open it.' }),
    viewport: z.strictObject({
      width: z.int().min(1).max(10000),
      height: z.int().min(1).max(10000),
    }),
    displayMode: z.enum(['browser', 'standalone']),
    language: localeSchema,
    timezone: z.string().min(1).max(64).meta({ description: "The device's IANA timezone." }),
    online: z.boolean(),
    requestId: z.string().min(1).max(64).optional(),
    errorEventId: z.string().min(1).max(64).optional(),
  })
  .meta({ id: 'FeedbackContext' });

export const createFeedbackSchema = z
  .strictObject({
    category: feedbackCategorySchema,
    message: z.string().trim().min(10).max(2000),
    attachmentFileId: z.uuid().optional().meta({
      description: 'A completed feedback_attachment upload of yours, at most an hour old.',
    }),
    context: feedbackContextSchema,
  })
  .meta({ id: 'CreateFeedbackRequest' });

export const createdFeedbackSchema = z.object({ id: z.uuid() }).meta({ id: 'CreatedFeedback' });

export const myFeedbackItemSchema = z
  .object({
    id: z.uuid(),
    category: feedbackCategorySchema,
    status: feedbackStatusSchema,
    excerpt: z.string().meta({ description: 'The first line, at most 140 characters.' }),
    createdAt: instantSchema,
    resolvedAt: instantSchema.nullable(),
  })
  .meta({ id: 'MyFeedbackItem' });

export const myFeedbackListSchema = paginatedSchema(myFeedbackItemSchema, 'MyFeedbackList');

export const myFeedbackQuerySchema = z
  .strictObject({ ...paginationQueryShape })
  .meta({ id: 'ListMyFeedbackQuery' });

const reporterSchema = z.object({
  id: z.uuid(),
  fullName: z.string(),
  avatarUrl: z.string().nullable(),
});

const companyRefSchema = z
  .object({ id: z.uuid(), code: z.string(), displayName: z.string() })
  .nullable();

export const feedbackListItemSchema = z
  .object({
    id: z.uuid(),
    category: feedbackCategorySchema,
    status: feedbackStatusSchema,
    excerpt: z.string().meta({ description: 'The first 140 characters.' }),
    hasAttachment: z.boolean(),
    reporter: reporterSchema,
    company: companyRefSchema.meta({ description: 'The active company when it was sent.' }),
    createdAt: instantSchema,
  })
  .meta({ id: 'FeedbackListItem' });

export const feedbackListSchema = paginatedSchema(feedbackListItemSchema, 'FeedbackList');

export const feedbackDetailSchema = feedbackListItemSchema
  .extend({
    message: z.string(),
    adminNote: z
      .string()
      .nullable()
      .meta({ description: 'Internal. Never shown to the reporter.' }),
    reporter: reporterSchema.extend({ email: z.string() }),
    context: z.object({
      route: z.string(),
      appVersion: z.string(),
      appRelease: z.string().nullable(),
      device: z.object({
        label: z.string().nullable(),
        browser: z.string().nullable(),
        os: z.string().nullable(),
        kind: z.enum(DEVICE_KINDS),
      }),
      viewport: z.object({ width: z.int(), height: z.int() }),
      displayMode: z.enum(['browser', 'standalone']),
      language: z.string(),
      timezone: z.string(),
      online: z.boolean(),
      requestId: z.string().nullable(),
      errorEventId: z.string().nullable(),
    }),
    attachment: z
      .object({ id: z.uuid(), url: z.string(), mimeType: z.string(), sizeBytes: z.int() })
      .nullable()
      .meta({ description: 'The screenshot; the URL is valid for 5 minutes.' }),
    statusChangedAt: instantSchema.nullable(),
    statusChangedBy: z.object({ id: z.uuid(), fullName: z.string() }).nullable(),
    resolvedAt: instantSchema.nullable(),
    updatedAt: instantSchema,
  })
  .meta({ id: 'FeedbackDetail' });

export const feedbackSummarySchema = z
  .object({ new: z.int().min(0), inReview: z.int().min(0) })
  .meta({ id: 'FeedbackSummary', description: 'Open items, for the navigation count.' });

/** `?status=new,in_review`: a comma-separated list of statuses. */
const statusListSchema = z
  .string()
  .max(40)
  .transform((value, ctx) => {
    const parts = value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    const statuses: (typeof FEEDBACK_STATUSES)[number][] = [];
    for (const part of parts) {
      const parsed = feedbackStatusSchema.safeParse(part);
      if (!parsed.success) {
        ctx.addIssue({ code: 'custom', message: `unknown status ${part}` });
        return z.NEVER;
      }
      statuses.push(parsed.data);
    }
    return statuses;
  })
  .meta({ description: 'Comma-separated statuses. Defaults to new,in_review ("Terbuka").' });

export const listFeedbackQuerySchema = z
  .strictObject({
    status: statusListSchema.optional(),
    category: feedbackCategorySchema.optional(),
    companyId: z.uuid().optional(),
    from: z.iso.datetime({ offset: true }).optional().meta({ description: 'Inclusive.' }),
    to: z.iso
      .datetime({ offset: true })
      .optional()
      .meta({ description: 'Exclusive. The range may span at most 1 year.' }),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListFeedbackQuery' });

export const updateFeedbackSchema = z
  .strictObject({
    status: feedbackStatusSchema.optional(),
    adminNote: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((body) => body.status !== undefined || body.adminNote !== undefined, {
    error: 'Send status, adminNote or both.',
  })
  .meta({ id: 'UpdateFeedbackRequest' });

export const feedbackIdParamSchema = z.strictObject({ id: z.uuid() });

export type CreateFeedbackInput = z.infer<typeof createFeedbackSchema>;
export type ListFeedbackQuery = z.infer<typeof listFeedbackQuerySchema>;
export type UpdateFeedbackInput = z.infer<typeof updateFeedbackSchema>;
export type FeedbackDetail = z.infer<typeof feedbackDetailSchema>;
export type FeedbackListItem = z.infer<typeof feedbackListItemSchema>;

export class CreateFeedbackDto extends createZodDto(createFeedbackSchema) {}
export class CreatedFeedbackDto extends createZodDto(createdFeedbackSchema) {}
export class MyFeedbackListDto extends createZodDto(myFeedbackListSchema) {}
export class MyFeedbackQueryDto extends createZodDto(myFeedbackQuerySchema) {}
export class FeedbackListDto extends createZodDto(feedbackListSchema) {}
export class ListFeedbackQueryDto extends createZodDto(listFeedbackQuerySchema) {}
export class FeedbackDetailDto extends createZodDto(feedbackDetailSchema) {}
export class FeedbackSummaryDto extends createZodDto(feedbackSummarySchema) {}
export class UpdateFeedbackDto extends createZodDto(updateFeedbackSchema) {}
export class FeedbackIdParamDto extends createZodDto(feedbackIdParamSchema) {}

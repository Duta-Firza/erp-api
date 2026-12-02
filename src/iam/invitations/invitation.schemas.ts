import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { paginatedSchema, paginationQueryShape } from '../../common/pagination/cursor';
import { instantSchema } from '../../common/schemas/common.schemas';
import { INVITATION_STATUSES } from '../../db/schema';
import { userSummarySchema } from '../auth/auth.schemas';
import { INVITATION_SKIP_REASONS } from './invitation-rules';

export const invitationStatusSchema = z.enum(INVITATION_STATUSES).meta({
  id: 'InvitationStatus',
  description:
    'sent (link pending), accepted, notified (the account already had a password), expired, ' +
    'revoked. A sent invitation past its expiry is reported as expired.',
});

export const invitationSchema = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    email: z.string().meta({ description: 'The address the invitation went to.' }),
    fullName: z.string(),
    status: invitationStatusSchema,
    sentAt: instantSchema.meta({ description: 'The last (re)send.' }),
    expiresAt: instantSchema.nullable().meta({ description: 'Null for notified.' }),
    acceptedAt: instantSchema.nullable(),
    revokedAt: instantSchema.nullable(),
    invitedBy: z.uuid().nullable(),
  })
  .meta({ id: 'Invitation' });

export const invitationListSchema = paginatedSchema(invitationSchema, 'InvitationList');

export const sendInvitationsRequestSchema = z
  .strictObject({
    userIds: z.array(z.uuid()).min(1).max(100).meta({
      description:
        'Users of this company (employees or company-role holders). Duplicates count once.',
    }),
  })
  .meta({ id: 'SendInvitationsRequest' });

export const sendInvitationsResponseSchema = z
  .object({
    sent: z.int().meta({ description: 'Activation links sent (accounts without a password).' }),
    notified: z.int().meta({ description: 'Accounts with a password told they were added.' }),
    skipped: z.array(
      z
        .object({
          userId: z.uuid(),
          reason: z.enum(INVITATION_SKIP_REASONS).meta({
            id: 'InvitationSkipReason',
            description:
              'not_member, account_disabled, already_invited (a pending link exists: resend it) or ' +
              'rate_limited (5 invitations per person per day).',
          }),
        })
        .meta({ id: 'SkippedInvitation' }),
    ),
  })
  .meta({ id: 'SendInvitationsResponse' });

export const listInvitationsQuerySchema = z
  .strictObject({
    status: invitationStatusSchema.optional(),
    userId: z.uuid().optional(),
    ...paginationQueryShape,
  })
  .meta({ id: 'ListInvitationsQuery' });

export const invitationIdParamSchema = z.strictObject({ id: z.uuid() });

const tokenInput = z.string().min(1).max(256).meta({
  description: 'From the email link fragment (`/activate#token=…`).',
});

export const activationCheckRequestSchema = z
  .strictObject({ token: tokenInput })
  .meta({ id: 'ActivationCheckRequest' });

export const activationCheckResponseSchema = z
  .object({ email: z.string(), companyName: z.string() })
  .meta({ id: 'ActivationCheck', description: 'Only the email and the company name.' });

export const activationRequestSchema = z
  .strictObject({
    token: tokenInput,
    password: z
      .string()
      .min(1)
      .max(1024)
      .meta({
        description:
          'At least 10 characters, not a common password and not the email address ' +
          '(PASSWORD_POLICY_VIOLATED).',
      }),
  })
  .meta({ id: 'ActivationRequest' });

export const activationResponseSchema = z
  .object({
    user: userSummarySchema,
    company: z.object({ id: z.uuid(), code: z.string() }).meta({
      id: 'ActivatedCompany',
      description: 'The inviting company: open it after activation.',
    }),
  })
  .meta({ id: 'ActivationResponse', description: 'Signed in. The session is in the cookie.' });

export class InvitationDto extends createZodDto(invitationSchema) {}
export class InvitationListDto extends createZodDto(invitationListSchema) {}
export class SendInvitationsRequestDto extends createZodDto(sendInvitationsRequestSchema) {}
export class SendInvitationsResponseDto extends createZodDto(sendInvitationsResponseSchema) {}
export class ListInvitationsQueryDto extends createZodDto(listInvitationsQuerySchema) {}
export class InvitationIdParamDto extends createZodDto(invitationIdParamSchema) {}
export class ActivationCheckRequestDto extends createZodDto(activationCheckRequestSchema) {}
export class ActivationCheckResponseDto extends createZodDto(activationCheckResponseSchema) {}
export class ActivationRequestDto extends createZodDto(activationRequestSchema) {}
export class ActivationResponseDto extends createZodDto(activationResponseSchema) {}

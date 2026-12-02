import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { localeSchema } from '../../common/schemas/common.schemas';

export const userSummarySchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    fullName: z.string(),
    locale: localeSchema,
    avatarUrl: z
      .string()
      .nullable()
      .meta({
        description:
          'Presigned profile photo URL, valid for 5 minutes (refetch on an image error). Null ' +
          'without a photo: show initials.',
      }),
  })
  .meta({ id: 'UserSummary', description: 'The signed-in user.' });

export const loginRequestSchema = z
  .strictObject({
    email: z.string().trim().min(1).max(320).meta({
      description: 'Matched case-insensitively after trimming.',
      example: 'admin@example.test',
    }),
    password: z.string().min(1).max(1024),
  })
  .meta({ id: 'LoginRequest' });

export const loginResponseSchema = z.object({ user: userSummarySchema }).meta({
  id: 'LoginResponse',
  description: 'Signed in. The session is in the erp_session cookie.',
});

export class LoginRequestDto extends createZodDto(loginRequestSchema) {}
export class LoginResponseDto extends createZodDto(loginResponseSchema) {}

const newPasswordInput = z
  .string()
  .min(1)
  .max(1024)
  .meta({
    description:
      'At least 10 characters, not a common password and not the email address ' +
      '(PASSWORD_POLICY_VIOLATED, with one error per problem: too_short, too_long, too_common, ' +
      'same_as_email).',
  });

export const passwordResetRequestSchema = z
  .strictObject({
    email: z.email().max(320).meta({ example: 'andi.pratama@example.test' }),
  })
  .meta({ id: 'PasswordResetRequest' });

export const passwordResetConfirmSchema = z
  .strictObject({
    token: z.string().min(1).max(256).meta({
      description: 'From the email link fragment (`/reset-password#token=…`).',
    }),
    newPassword: newPasswordInput,
  })
  .meta({ id: 'PasswordResetConfirmRequest' });

export const changePasswordSchema = z
  .strictObject({
    currentPassword: z.string().min(1).max(1024),
    newPassword: newPasswordInput,
  })
  .meta({ id: 'ChangePasswordRequest' });

export class PasswordResetRequestDto extends createZodDto(passwordResetRequestSchema) {}
export class PasswordResetConfirmDto extends createZodDto(passwordResetConfirmSchema) {}
export class ChangePasswordDto extends createZodDto(changePasswordSchema) {}

import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema, localeSchema } from '../../common/schemas/common.schemas';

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

const mfaMethodSchema = z.enum(['totp', 'recovery_code']).meta({ id: 'MfaLoginMethod' });

export const signedInSchema = z
  .object({ status: z.literal('signed_in'), user: userSummarySchema })
  .meta({
    id: 'LoginSignedIn',
    description: 'Signed in. The session is in the erp_session cookie.',
  });

export const mfaRequiredSchema = z
  .object({
    status: z.literal('mfa_required'),
    methods: z.array(mfaMethodSchema).meta({
      description:
        'The second factors accepted: always `totp`, plus `recovery_code` while unused recovery ' +
        'codes are left.',
    }),
    expiresAt: instantSchema.meta({ description: 'When the challenge ends (5 minutes).' }),
  })
  .meta({
    id: 'LoginMfaRequired',
    description:
      'The password is right and the account has 2FA (OPS-05). No session yet: the challenge is ' +
      'in the erp_mfa cookie; send a code to POST /auth/mfa/verify.',
  });

export const loginResponseSchema = z
  .discriminatedUnion('status', [signedInSchema, mfaRequiredSchema])
  .meta({
    id: 'LoginResponse',
    description: 'Signed in, or a second factor is needed (`status`).',
  });

export const mfaVerifyRequestSchema = z
  .union([
    z.strictObject({
      code: z
        .string()
        .regex(/^\d{6}$/)
        .meta({ description: 'The 6-digit code of the app.' }),
    }),
    z.strictObject({
      recoveryCode: z.string().trim().min(10).max(14).meta({
        description:
          'An unused recovery code, `XXXXX-XXXXX`; case, spaces and hyphens are ignored.',
      }),
    }),
  ])
  .meta({ id: 'MfaVerifyRequest', description: 'A TOTP code or a recovery code, never both.' });

export const mfaVerifyResponseSchema = z
  .object({
    status: z.literal('signed_in'),
    user: userSummarySchema,
    recoveryCodesRemaining: z
      .int()
      .min(0)
      .max(10)
      .nullable()
      .meta({
        description:
          'Only after a recovery code: the unused codes left (suggest new ones at 3 or fewer). ' +
          'Null after a TOTP code.',
      }),
  })
  .meta({
    id: 'MfaVerifyResponse',
    description: 'Signed in. The session is in the erp_session cookie.',
  });

export class LoginRequestDto extends createZodDto(loginRequestSchema) {}
/** A union: a DTO constant, since a class cannot extend a union type. */
export const LoginResponseDto = createZodDto(loginResponseSchema);
/**
 * A union: a DTO constant, validated by the pipe given on the parameter (the global pipe sees no
 * DTO class there).
 */
export const MfaVerifyRequestDto = createZodDto(mfaVerifyRequestSchema);
export type MfaVerifyRequest = z.output<typeof mfaVerifyRequestSchema>;
export class MfaVerifyResponseDto extends createZodDto(mfaVerifyResponseSchema) {}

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

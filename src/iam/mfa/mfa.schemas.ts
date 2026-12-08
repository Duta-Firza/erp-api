import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema } from '../../common/schemas/common.schemas';

export const myMfaSchema = z
  .object({
    enabled: z.boolean().meta({ description: 'Two-step verification is on.' }),
    required: z.boolean().meta({
      description:
        'A role requires it: any group role, or company_admin or hr_admin in any company.',
    }),
    setupRequired: z.boolean().meta({
      description:
        'Required, enforced and not on yet: every route outside the setup allowlist answers ' +
        '403 MFA_SETUP_REQUIRED. Send the user to /two-factor-setup.',
    }),
    enforced: z
      .boolean()
      .meta({ description: 'MFA_ENFORCE_FOR_ADMINS (always true in production).' }),
    enabledAt: instantSchema.nullable(),
    recoveryCodesRemaining: z.int().min(0).max(10).nullable().meta({
      description: 'Unused recovery codes; null when 2FA is off. Suggest new ones at 3 or fewer.',
    }),
    reauthRequired: z.boolean().meta({
      description:
        'This session signed in more than 10 minutes ago: starting a setup, new recovery codes ' +
        'and turning 2FA off need currentPassword.',
    }),
  })
  .meta({ id: 'MyMfa', description: 'My two-step verification (OPS-05).' });

const currentPassword = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .meta({
    description:
      'Needed when reauthRequired (CURRENT_PASSWORD_REQUIRED, CURRENT_PASSWORD_INVALID); ignored ' +
      'otherwise.',
  });

export const mfaReauthSchema = z
  .strictObject({ currentPassword })
  .meta({ id: 'MfaReauthRequest', description: 'The password, when the sign-in is not recent.' });

export const mfaSetupResponseSchema = z
  .object({
    secret: z.string().meta({
      description: 'The key in base32, in groups of four, for typing into an app.',
      example: 'MJUW Y3ZN MRSX MLLU N52H ALLT MVRX EZLU',
    }),
    otpauthUri: z.string().meta({
      description:
        'otpauth://totp/BILO:<email>?secret=…: the "Buka di aplikasi autentikator" link.',
    }),
    qrCodeSvg: z.string().meta({
      description: 'The QR code of otpauthUri, as a data:image/svg+xml;base64 URL for an <img>.',
    }),
    expiresAt: instantSchema.meta({ description: 'Confirm before this (15 minutes).' }),
  })
  .meta({ id: 'MfaSetup', description: 'A new setup. The secret is shown only here.' });

export const mfaConfirmSchema = z
  .strictObject({
    code: z
      .string()
      .regex(/^\d{6}$/)
      .meta({ description: 'A 6-digit code of the new secret.' }),
  })
  .meta({ id: 'MfaConfirmRequest' });

export const recoveryCodesSchema = z
  .object({
    recoveryCodes: z
      .array(z.string())
      .length(10)
      .meta({
        description:
          'Ten single-use codes, XXXXX-XXXXX, shown only now. Keep them in memory; "Unduh (.txt)" ' +
          'builds the file in the browser.',
      }),
  })
  .meta({ id: 'RecoveryCodes' });

export const mfaResetSchema = z
  .strictObject({
    reason: z.string().trim().min(5).max(500).meta({ description: 'Why, for the audit log.' }),
  })
  .meta({ id: 'MfaResetRequest' });

export class MyMfaDto extends createZodDto(myMfaSchema) {}
export class MfaReauthDto extends createZodDto(mfaReauthSchema) {}
export class MfaSetupDto extends createZodDto(mfaSetupResponseSchema) {}
export class MfaConfirmDto extends createZodDto(mfaConfirmSchema) {}
export class RecoveryCodesDto extends createZodDto(recoveryCodesSchema) {}
export class MfaResetDto extends createZodDto(mfaResetSchema) {}

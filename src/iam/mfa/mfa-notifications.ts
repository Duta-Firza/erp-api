import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import {
  defineNotificationType,
  NotificationTypes,
} from '../../platform/notifications/notification-types';
import { RECOVERY_CODES_LOW } from './recovery-codes';

export const ACCOUNT_SECURITY_EVENTS = [
  'mfa_enabled',
  'mfa_disabled',
  'mfa_reset',
  'recovery_codes_regenerated',
  'recovery_code_used',
  'mfa_locked',
] as const;
export type AccountSecurityEvent = (typeof ACCOUNT_SECURITY_EVENTS)[number];

export const accountSecurityPayloadSchema = z.strictObject({
  event: z.enum(ACCOUNT_SECURITY_EVENTS),
  /** Recovery codes left, after `recovery_code_used`. */
  remaining: z.int().min(0).max(10).optional(),
});
export type AccountSecurityPayload = z.infer<typeof accountSecurityPayloadSchema>;

const PATH = '/account/security';

type Copy = { readonly title: string; readonly body: string };

function copyOf(locale: 'id' | 'en', payload: AccountSecurityPayload): Copy {
  const remaining = payload.remaining ?? 0;
  const low = remaining <= RECOVERY_CODES_LOW;
  if (locale === 'en') {
    switch (payload.event) {
      case 'mfa_enabled':
        return {
          title: 'Two-step verification is on',
          body: "Two-step verification was just turned on for your account. If this wasn't you, contact your admin right away.",
        };
      case 'mfa_disabled':
        return {
          title: 'Two-step verification is off',
          body: "Two-step verification was just turned off for your account. If this wasn't you, change your password and contact your admin right away.",
        };
      case 'mfa_reset':
        return {
          title: 'Two-step verification was reset',
          body: 'An admin reset two-step verification on your account and signed you out on every device. You can set it up again under My account → Security.',
        };
      case 'recovery_codes_regenerated':
        return {
          title: 'New recovery codes created',
          body: "New recovery codes were just created for your account, and the old ones no longer work. If this wasn't you, contact your admin right away.",
        };
      case 'recovery_code_used':
        return {
          title: 'A recovery code was used',
          body:
            `A recovery code was just used to sign in to your account. ${remaining} ${remaining === 1 ? 'code' : 'codes'} left.` +
            (low ? ' Create new recovery codes under My account → Security.' : '') +
            " If this wasn't you, contact your admin right away.",
        };
      case 'mfa_locked':
        return {
          title: 'Two-step verification locked for now',
          body: "Too many wrong codes were entered while signing in to your account, so we locked it for a while. If this wasn't you, change your password right away.",
        };
    }
  }
  switch (payload.event) {
    case 'mfa_enabled':
      return {
        title: 'Verifikasi dua langkah aktif',
        body: 'Verifikasi dua langkah baru saja diaktifkan di akunmu. Kalau ini bukan kamu, segera hubungi admin.',
      };
    case 'mfa_disabled':
      return {
        title: 'Verifikasi dua langkah dinonaktifkan',
        body: 'Verifikasi dua langkah baru saja dinonaktifkan di akunmu. Kalau ini bukan kamu, segera ganti kata sandimu dan hubungi admin.',
      };
    case 'mfa_reset':
      return {
        title: 'Verifikasi dua langkah direset',
        body: 'Admin mereset verifikasi dua langkah di akunmu dan mengeluarkanmu dari semua perangkat. Kamu bisa mengaturnya lagi di Akun saya → Keamanan.',
      };
    case 'recovery_codes_regenerated':
      return {
        title: 'Kode pemulihan baru dibuat',
        body: 'Kode pemulihan baru saja dibuat ulang untuk akunmu, dan kode lama sudah tidak berlaku. Kalau ini bukan kamu, segera hubungi admin.',
      };
    case 'recovery_code_used':
      return {
        title: 'Kode pemulihan dipakai',
        body:
          `Kode pemulihan baru saja dipakai untuk masuk ke akunmu. Sisa ${remaining} kode.` +
          (low ? ' Buat ulang kode pemulihan di Akun saya → Keamanan.' : '') +
          ' Kalau ini bukan kamu, segera hubungi admin.',
      };
    case 'mfa_locked':
      return {
        title: 'Verifikasi dua langkah dikunci sementara',
        body: 'Ada terlalu banyak kode salah saat masuk ke akunmu, jadi kami menguncinya untuk sementara. Kalau ini bukan kamu, segera ganti kata sandimu.',
      };
  }
}

/**
 * OPS-05 on PLT-04: changes to the account's two-factor authentication, in the app and by email
 * (push off). The email cannot be turned off (`emailLocked`). The payload holds only the event and
 * a count, so the full and public variants are the same.
 */
export const accountSecurityType = defineNotificationType<AccountSecurityPayload>({
  type: 'account.security',
  category: 'account',
  inApp: true,
  email: true,
  push: false,
  emailLocked: true,
  schema: accountSecurityPayloadSchema,
  render: (locale, payload) => ({ ...copyOf(locale, payload), path: PATH }),
});

/** Registers the IAM notification types (OPS-05) at startup. */
@Injectable()
export class IamNotificationTypes implements OnModuleInit {
  constructor(private readonly types: NotificationTypes) {}

  onModuleInit(): void {
    this.types.register(accountSecurityType);
  }
}

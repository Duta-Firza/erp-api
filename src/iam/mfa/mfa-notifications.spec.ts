import { describe, expect, it } from 'vitest';
import { ACCOUNT_SECURITY_EVENTS, accountSecurityType } from './mfa-notifications';

describe('account.security (OPS-05 on PLT-04)', () => {
  it('is in the app and by email, never by push, and its email cannot be turned off', () => {
    expect(accountSecurityType).toMatchObject({
      category: 'account',
      inApp: true,
      email: true,
      push: false,
      emailLocked: true,
    });
  });

  it('links to the security page and reads the same in the app and in the email', () => {
    for (const event of ACCOUNT_SECURITY_EVENTS) {
      for (const locale of ['id', 'en'] as const) {
        const full = accountSecurityType.render(locale, { event, remaining: 2 }, 'full');
        expect(full.path).toBe('/account/security');
        expect(accountSecurityType.render(locale, { event, remaining: 2 }, 'public')).toEqual(full);
      }
    }
  });

  it('uses the spec copy when 2FA is turned on', () => {
    expect(accountSecurityType.render('id', { event: 'mfa_enabled' }, 'public').body).toBe(
      'Verifikasi dua langkah baru saja diaktifkan di akunmu. Kalau ini bukan kamu, segera hubungi admin.',
    );
  });

  it('counts the recovery codes left and suggests new ones at 3 or fewer', () => {
    const many = accountSecurityType.render(
      'id',
      { event: 'recovery_code_used', remaining: 7 },
      'full',
    );
    expect(many.body).toContain('Sisa 7 kode.');
    expect(many.body).not.toContain('Buat ulang');
    const few = accountSecurityType.render(
      'en',
      { event: 'recovery_code_used', remaining: 1 },
      'full',
    );
    expect(few.body).toContain('1 code left.');
    expect(few.body).toContain('Create new recovery codes');
  });
});

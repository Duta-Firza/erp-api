import { describe, expect, it } from 'vitest';
import { EmailDataError, parseEmailData, renderEmail } from './email-renderer';
import { appUrl, escapeHtml } from './templates/html';
import type { EmailRenderContext } from './templates/template';

const context = (overrides: Partial<EmailRenderContext> = {}): EmailRenderContext => ({
  locale: 'id',
  appOrigin: 'https://erp.example.com',
  groupName: 'Duta Firza Group',
  logoCid: null,
  ...overrides,
});

/** Every href in the HTML part. */
function links(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? '');
}

describe('email_test template', () => {
  it('renders Indonesian (friendly, "kamu") by default locale id', () => {
    const email = renderEmail('email_test', {}, context());
    expect(email.subject).toBe('Email uji dari Duta Firza Group');
    expect(email.text).toContain('Kamu tidak perlu melakukan apa pun.');
    expect(email.text).toContain('Buka BILO:\nhttps://erp.example.com/');
    expect(email.html).toContain('<html lang="id">');
    expect(email.html).toContain('Pengaturan email sudah berfungsi');
    expect(email.html).toContain(
      'Email ini dikirim otomatis oleh Duta Firza Group melalui BILO by Duta Firza, jadi tidak perlu dibalas.',
    );
  });

  it('renders English', () => {
    const email = renderEmail('email_test', {}, context({ locale: 'en' }));
    expect(email.subject).toBe('Test email from Duta Firza Group');
    expect(email.text).toContain("You don't need to do anything.");
    expect(email.text).toContain('Open BILO:\nhttps://erp.example.com/');
    expect(email.html).toContain('<html lang="en">');
    expect(email.html).toContain(
      'This email was sent automatically by Duta Firza Group through BILO by Duta Firza, so there&#39;s no need to reply.',
    );
  });

  it('builds every link absolute from APP_ORIGIN', () => {
    for (const locale of ['id', 'en'] as const) {
      const email = renderEmail('email_test', {}, context({ locale }));
      expect(links(email.html).length).toBeGreaterThan(0);
      expect(links(email.html).every((href) => href.startsWith('https://erp.example.com/'))).toBe(
        true,
      );
    }
  });

  it('escapes interpolated values in the HTML part only', () => {
    const groupName = 'Duta <script>alert("x")</script> & Co';
    const email = renderEmail('email_test', {}, context({ groupName }));
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('Duta &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co');
    expect(email.text).toContain(groupName);
  });

  it('draws the button and the link in BILO Navy', () => {
    const html = renderEmail('email_test', {}, context()).html;
    expect(html).toContain('background:#102D68;');
    expect(html).toContain('color:#102D68;');
    expect(html).not.toContain('#1d4ed8');
  });

  it('shows the inline logo only when the layout gets one', () => {
    expect(renderEmail('email_test', {}, context()).html).not.toContain('<img');
    expect(renderEmail('email_test', {}, context({ logoCid: 'group-logo' })).html).toContain(
      'src="cid:group-logo"',
    );
  });

  it('refuses unexpected data without echoing values', () => {
    const run = () => parseEmailData('email_test', { token: 'secret-token-value' });
    expect(run).toThrow(EmailDataError);
    expect(run).not.toThrow(/secret-token-value/);
  });
});

describe('password_reset template (IAM-02)', () => {
  const data = { fullName: 'Ayu <Lestari>', token: 'tok_en-123', expiresInMinutes: 30 };

  it('renders Indonesian with the link in the fragment', () => {
    const email = renderEmail('password_reset', data, context());
    expect(email.subject).toBe('Atur ulang kata sandimu');
    expect(email.text).toContain('Halo Ayu <Lestari>,');
    expect(email.text).toContain(
      'Buat kata sandi baru:\nhttps://erp.example.com/reset-password#token=tok_en-123',
    );
    expect(email.text).toContain('Tautan ini berlaku 30 menit dan hanya bisa dipakai sekali.');
    expect(email.text).toContain('kata sandi akun BILO-mu');
    expect(email.html).toContain('Halo Ayu &lt;Lestari&gt;,');
    expect(links(email.html)).toEqual([
      'https://erp.example.com/reset-password#token=tok_en-123',
      'https://erp.example.com/reset-password#token=tok_en-123',
    ]);
  });

  it('renders English', () => {
    const email = renderEmail('password_reset', data, context({ locale: 'en' }));
    expect(email.subject).toBe('Reset your password');
    expect(email.text).toContain('Hi Ayu <Lestari>,');
    expect(email.text).toContain('This link works for 30 minutes and can only be used once.');
    expect(email.text).toContain(
      "If you didn't ask to reset your password, you can ignore this email. Your password won't change.",
    );
  });

  it('needs the name, the token and the expiry', () => {
    expect(() => parseEmailData('password_reset', { fullName: 'Ayu', token: 'x' })).toThrow(
      /expiresInMinutes/,
    );
  });
});

describe('attendance_clock_out_reminder template (ATT-11)', () => {
  const data = {
    fullName: 'Budi <Santoso>',
    companyCode: 'DF',
    date: '2026-11-16',
    clockInTime: '08:05',
    timezone: 'Asia/Makassar' as const,
    place: 'Kantor Pusat',
  };

  it('renders Indonesian with the clock-in and a link to the company Home', () => {
    const email = renderEmail('attendance_clock_out_reminder', data, context());
    expect(email.subject).toBe('Kamu belum absen pulang');
    expect(email.text).toContain('Halo Budi <Santoso>,');
    expect(email.text).toContain(
      'Kamu absen masuk pada Senin, 16 November 2026 pukul 08:05 WITA di Kantor Pusat, tapi belum absen pulang.',
    );
    expect(email.text).toContain('buka BILO dan absen pulang');
    expect(email.html).toContain('Halo Budi &lt;Santoso&gt;,');
    expect(links(email.html)).toEqual(['https://erp.example.com/df', 'https://erp.example.com/df']);
  });

  it('renders English, without a place when none is known', () => {
    const email = renderEmail(
      'attendance_clock_out_reminder',
      { ...data, place: null },
      context({ locale: 'en' }),
    );
    expect(email.subject).toBe("You haven't clocked out yet");
    expect(email.text).toContain(
      "You clocked in on Monday, 16 November 2026 at 08:05 WITA, but haven't clocked out yet.",
    );
    expect(email.text).toContain('This reminder is sent only once for that day.');
  });

  it('needs a valid company code and time', () => {
    expect(() =>
      parseEmailData('attendance_clock_out_reminder', { ...data, companyCode: '../x' }),
    ).toThrow(/companyCode/);
    expect(() =>
      parseEmailData('attendance_clock_out_reminder', { ...data, clockInTime: '8:05' }),
    ).toThrow(/clockInTime/);
  });
});

describe('appUrl', () => {
  it('builds an absolute URL on the origin, with the token in the fragment', () => {
    expect(appUrl('https://erp.example.com', '/reset-password', { token: 'a+b/c' })).toBe(
      'https://erp.example.com/reset-password#token=a%2Bb%2Fc',
    );
    expect(appUrl('http://localhost:5173', '/')).toBe('http://localhost:5173/');
  });

  it('refuses paths that would leave the origin', () => {
    expect(() => appUrl('https://erp.example.com', '//evil.example.com/x')).toThrow();
    expect(() => appUrl('https://erp.example.com', 'https://evil.example.com/')).toThrow();
  });
});

describe('escapeHtml', () => {
  it('escapes the five HTML special characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });
});

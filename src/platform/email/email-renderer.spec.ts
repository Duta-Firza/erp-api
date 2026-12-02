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
  it('renders Indonesian (formal) by default locale id', () => {
    const email = renderEmail('email_test', {}, context());
    expect(email.subject).toBe('Email uji dari Duta Firza Group');
    expect(email.text).toContain('Anda tidak perlu melakukan apa pun.');
    expect(email.text).toContain('Buka ERP:\nhttps://erp.example.com/');
    expect(email.html).toContain('<html lang="id">');
    expect(email.html).toContain('Pengaturan email berfungsi');
    expect(email.html).toContain('Mohon tidak membalas email ini.');
  });

  it('renders English', () => {
    const email = renderEmail('email_test', {}, context({ locale: 'en' }));
    expect(email.subject).toBe('Test email from Duta Firza Group');
    expect(email.text).toContain('You do not need to do anything.');
    expect(email.html).toContain('<html lang="en">');
    expect(email.html).toContain('Please do not reply to it.');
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

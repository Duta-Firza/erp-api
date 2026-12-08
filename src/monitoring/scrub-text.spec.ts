import { describe, expect, it } from 'vitest';
import {
  maskDeep,
  maskText,
  pathOfUrl,
  REASON_MAX_LENGTH,
  scrubReason,
  stripQueryParams,
  stripUrl,
} from './scrub-text';

describe('maskText', () => {
  it('masks email addresses', () => {
    expect(maskText('No account for andi.pratama+test@duta-firza.co.id here')).toBe(
      'No account for [email] here',
    );
  });

  it('masks Indonesian phone numbers in the usual spellings', () => {
    expect(maskText('call +62 812-3456-7890 or 081234567890 or 6281234567890')).toBe(
      'call [phone] or [phone] or [phone]',
    );
  });

  it('masks coordinate pairs but keeps short decimals', () => {
    expect(maskText('at -6.200012, 106.816666 within 12.5 m')).toBe('at [coords] within 12.5 m');
    expect(maskText('lat/lon -6.2000;106.8166')).toBe('lat/lon [coords]');
  });

  it('masks Bearer values and long tokens, but keeps UUIDs', () => {
    expect(maskText('Authorization: Bearer abc.def-ghi_jkl')).toBe('Authorization: Bearer [token]');
    const token = 'k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2hI8jK1lM';
    expect(maskText(`reset token ${token}`)).toBe('reset token [token]');
    const uuid = '0193a5f0-7c1e-7b2a-9c3d-4e5f60718293';
    expect(maskText(`user ${uuid} failed`)).toBe(`user ${uuid} failed`);
  });

  it('leaves ordinary messages alone', () => {
    const message = 'connect ECONNREFUSED 127.0.0.1:5432 after 2026-12-08T03:00:00.000Z';
    expect(maskText(message)).toBe(message);
  });
});

describe('stripQueryParams', () => {
  it('removes the values of a failed query, up to the stack frames', () => {
    expect(
      stripQueryParams(
        'Failed query: select 1 where email = $1\nparams: andi@example.test,Andi\n    at Query (pg.js:1:1)',
      ),
    ).toBe('Failed query: select 1 where email = $1\n    at Query (pg.js:1:1)');
    expect(maskText('Failed query: update x set a = $1\nparams: Budi Santoso')).toBe(
      'Failed query: update x set a = $1',
    );
  });
});

describe('URLs', () => {
  it('strips the query string and the fragment', () => {
    expect(stripUrl('https://app.example/activate#token=abc')).toBe('https://app.example/activate');
    expect(stripUrl('/api/v1/employees?search=Andi')).toBe('/api/v1/employees');
    expect(stripUrl('/plain')).toBe('/plain');
  });

  it('reduces a URL to its path', () => {
    expect(pathOfUrl('https://api.example/api/v1/me?x=1#y')).toBe('/api/v1/me');
    expect(pathOfUrl('https://api.example')).toBe('/');
    expect(pathOfUrl('/api/health?probe=1')).toBe('/api/health');
  });
});

describe('scrubReason', () => {
  it('keeps the first line, masked', () => {
    expect(scrubReason('Mailbox unavailable for budi@example.test\n    at SMTPConnection')).toBe(
      'Mailbox unavailable for [email]',
    );
  });

  it('cuts long reasons to 300 characters', () => {
    const reason = scrubReason('x'.repeat(10).concat(' ', 'word '.repeat(200)));
    expect(reason).toHaveLength(REASON_MAX_LENGTH);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('turns a missing reason into an empty string', () => {
    expect(scrubReason(undefined)).toBe('');
  });
});

describe('maskDeep', () => {
  it('masks strings at every level and keeps other values', () => {
    expect(
      maskDeep({ to: 'a@b.co', nested: [{ phone: '081234567890' }], count: 3, ok: true }),
    ).toEqual({ to: '[email]', nested: [{ phone: '[phone]' }], count: 3, ok: true });
  });
});

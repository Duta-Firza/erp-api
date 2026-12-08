import { describe, expect, it } from 'vitest';
import { MAX_PUSH_PAYLOAD_BYTES, PushRetryError, pushPayload } from '../notification-delivery';
import { pushBackoff } from '../notifications.processor';
import { isAllowedPushEndpoint } from './endpoint-allowlist';
import { parseRetryAfter, topicOf, vapidKeyId } from './push-sender';

describe('the push endpoint allowlist (PLT-04)', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QGx1',
    'https://wns2-db5p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true);
  });

  it.each([
    ['http, not https', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['an IPv4 address', 'https://142.250.4.95/fcm/send/abc'],
    ['an IPv6 address', 'https://[::1]/push'],
    ['a private host', 'https://localhost/push'],
    ['an unknown host', 'https://push.example.com/abc'],
    ['a look-alike host', 'https://fcm.googleapis.com.evil.test/abc'],
    ['a suffix without a dot', 'https://evilfcm.googleapis.com.test/abc'],
    ['credentials', 'https://user:pass@fcm.googleapis.com/fcm/send/abc'],
    ['not a URL', 'fcm.googleapis.com/abc'],
    ['too long', `https://fcm.googleapis.com/${'a'.repeat(1000)}`],
  ])('refuses %s', (_label, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false);
  });

  it('accepts hosts added by WEB_PUSH_ALLOWED_HOSTS', () => {
    expect(isAllowedPushEndpoint('https://push.example.com/abc', ['push.example.com'])).toBe(true);
    expect(isAllowedPushEndpoint('https://a.push.example.com/abc', ['push.example.com'])).toBe(
      true,
    );
  });
});

describe('push helpers', () => {
  it('parses Retry-After as seconds or an HTTP date', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120);
    expect(parseRetryAfter('Thu, 03 Dec 2026 00:01:00 GMT', now)).toBe(60);
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });

  it('builds a 32-character base64url topic from a tag', () => {
    const topic = topicOf('approval:0193d7a0-0000-7000-8000-000000000001');
    expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(topicOf('approval:0193d7a0-0000-7000-8000-000000000001')).toBe(topic);
    expect(vapidKeyId('key-a')).not.toBe(vapidKeyId('key-b'));
  });

  it('keeps the push payload within 2 KB by shortening the text', () => {
    const message = {
      v: 1 as const,
      id: null,
      title: 'Perlu persetujuanmu',
      body: 'x'.repeat(5000),
      url: '/df/approvals/1',
      tag: 't',
    };
    const json = pushPayload(message);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(MAX_PUSH_PAYLOAD_BYTES);
    expect(JSON.parse(json)).toMatchObject({
      v: 1,
      title: 'Perlu persetujuanmu',
      url: '/df/approvals/1',
    });
    expect(pushPayload({ ...message, body: 'pendek' })).toBe(
      JSON.stringify({ ...message, body: 'pendek' }),
    );
  });

  it('backs off exponentially from 1 minute and honours a longer Retry-After', () => {
    expect(pushBackoff(1)).toBe(60_000);
    expect(pushBackoff(3)).toBe(240_000);
    expect(pushBackoff(1, 'push', new PushRetryError('429', 600))).toBe(600_000);
    expect(pushBackoff(4, 'push', new PushRetryError('503', 10))).toBe(480_000);
  });
});

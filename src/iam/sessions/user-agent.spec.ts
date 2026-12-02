import { describe, expect, it } from 'vitest';
import { parseUserAgent } from './user-agent';

// Real user agents of current browsers.
const UA = {
  chromeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeLinux:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeAndroid:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36',
  chromeAndroidTablet:
    'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Safari/537.36',
  chromeIos:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.103 Mobile/15E148 Safari/604.1',
  chromeOs:
    'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safariMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1.1 Safari/605.1.15',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1.1 Mobile/15E148 Safari/604.1',
  safariIpad:
    'Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Mobile/15E148 Safari/604.1',
  firefoxWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  firefoxLinux: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  firefoxAndroid: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
  firefoxIos:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
  edgeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86',
  edgeAndroid:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.2903.87',
  edgeIos:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/131.2903.92 Mobile/15E148 Safari/605.1.15',
  samsungAndroid:
    'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36',
  samsungTablet:
    'Mozilla/5.0 (Linux; Android 13; SAMSUNG SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Safari/537.36',
} as const;

describe('parseUserAgent (IAM-04)', () => {
  it.each([
    [UA.chromeWindows, 'Chrome', 'Windows', 'desktop'],
    [UA.chromeMac, 'Chrome', 'macOS', 'desktop'],
    [UA.chromeLinux, 'Chrome', 'Linux', 'desktop'],
    [UA.chromeAndroid, 'Chrome', 'Android', 'mobile'],
    [UA.chromeAndroidTablet, 'Chrome', 'Android', 'tablet'],
    [UA.chromeIos, 'Chrome', 'iOS', 'mobile'],
    [UA.chromeOs, 'Chrome', 'ChromeOS', 'desktop'],
    [UA.safariMac, 'Safari', 'macOS', 'desktop'],
    [UA.safariIphone, 'Safari', 'iOS', 'mobile'],
    [UA.safariIpad, 'Safari', 'iOS', 'tablet'],
    [UA.firefoxWindows, 'Firefox', 'Windows', 'desktop'],
    [UA.firefoxLinux, 'Firefox', 'Linux', 'desktop'],
    [UA.firefoxAndroid, 'Firefox', 'Android', 'mobile'],
    [UA.firefoxIos, 'Firefox', 'iOS', 'mobile'],
    [UA.edgeWindows, 'Edge', 'Windows', 'desktop'],
    [UA.edgeAndroid, 'Edge', 'Android', 'mobile'],
    [UA.edgeIos, 'Edge', 'iOS', 'mobile'],
    [UA.samsungAndroid, 'Samsung Internet', 'Android', 'mobile'],
    [UA.samsungTablet, 'Samsung Internet', 'Android', 'tablet'],
  ] as const)('parses %s', (ua, browser, os, kind) => {
    expect(parseUserAgent(ua)).toEqual({ label: `${browser} · ${os}`, browser, os, kind });
  });

  it('labels a partly known device with what it knows', () => {
    expect(parseUserAgent('curl/8.7.1 (Windows NT 10.0)')).toEqual({
      label: 'Windows',
      browser: null,
      os: 'Windows',
      kind: 'desktop',
    });
  });

  it.each([null, undefined, '', '   ', 'curl/8.7.1', 'vitest', 'Googlebot/2.1'])(
    'returns an unknown device for %j',
    (ua) => {
      expect(parseUserAgent(ua)).toEqual({ label: null, browser: null, os: null, kind: 'unknown' });
    },
  );
});

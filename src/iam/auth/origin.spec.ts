import { describe, expect, it } from 'vitest';
import { isOriginAllowed } from './origin';

const APP = 'https://erp.example.com';

describe('isOriginAllowed (CSRF check)', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('lets safe method %s through', (method) => {
    expect(isOriginAllowed(method, { origin: 'https://evil.example' }, APP)).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post'])('checks %s', (method) => {
    expect(isOriginAllowed(method, { origin: APP }, APP)).toBe(true);
    expect(isOriginAllowed(method, { origin: 'https://evil.example' }, APP)).toBe(false);
    expect(isOriginAllowed(method, { origin: `${APP}.evil.example` }, APP)).toBe(false);
    expect(isOriginAllowed(method, { origin: 'null' }, APP)).toBe(false);
  });

  it('accepts a missing Origin only with Sec-Fetch-Site: same-origin', () => {
    expect(isOriginAllowed('POST', {}, APP)).toBe(false);
    expect(isOriginAllowed('POST', { 'sec-fetch-site': 'same-origin' }, APP)).toBe(true);
    expect(isOriginAllowed('POST', { 'sec-fetch-site': 'cross-site' }, APP)).toBe(false);
    expect(isOriginAllowed('POST', { 'sec-fetch-site': 'same-site' }, APP)).toBe(false);
  });

  it('lets a wrong Origin win over Sec-Fetch-Site', () => {
    expect(
      isOriginAllowed(
        'POST',
        { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
        APP,
      ),
    ).toBe(false);
  });

  it('refuses duplicated headers', () => {
    expect(isOriginAllowed('POST', { origin: [APP, APP] }, APP)).toBe(false);
  });
});

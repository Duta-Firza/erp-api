import { describe, expect, it } from 'vitest';
import { securityHeadersFor } from './security-headers';

describe('the API security headers (OPS-05)', () => {
  it('adds the strict set and no-store to API responses', () => {
    expect(securityHeadersFor('/api/v1/me', false)).toEqual({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'no-store',
    });
  });

  it('keeps a Cache-Control the handler set', () => {
    expect(securityHeadersFor('/api/v1/client-config', true)).not.toHaveProperty('cache-control');
  });

  it('leaves the CSP off Swagger UI only', () => {
    expect(securityHeadersFor('/api/docs', false)).not.toHaveProperty('content-security-policy');
    expect(securityHeadersFor('/api/docs/openapi.json', false)).toMatchObject({
      'x-frame-options': 'DENY',
    });
    expect(securityHeadersFor('/api/docsx', false)).toHaveProperty('content-security-policy');
  });

  it('touches nothing outside /api', () => {
    expect(securityHeadersFor('/', false)).toBeNull();
    expect(securityHeadersFor('/apix', false)).toBeNull();
  });
});

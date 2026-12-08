import type { FastifyInstance } from 'fastify';

/** The strict policy of every JSON response: the API serves no documents, scripts or frames. */
export const API_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

/** Headers on every `/api` response (OPS-05). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': API_CONTENT_SECURITY_POLICY,
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

/** Swagger UI needs its own scripts and styles, so the strict CSP leaves it out (`API_DOCS_ENABLED`). */
const DOCS_PREFIX = '/api/docs';

/**
 * The headers for one response, given its path and whether the handler already set
 * `Cache-Control`: the security headers, and `Cache-Control: no-store` unless the handler chose
 * its own (the probes, `client-config`, downloads). Swagger UI keeps its scripts: no CSP there.
 */
export function securityHeadersFor(
  path: string,
  hasCacheControl: boolean,
): Record<string, string> | null {
  if (path !== '/api' && !path.startsWith('/api/')) {
    return null;
  }
  const headers: Record<string, string> = { ...SECURITY_HEADERS };
  if (path === DOCS_PREFIX || path.startsWith(`${DOCS_PREFIX}/`)) {
    delete headers['content-security-policy'];
  }
  if (!hasCacheControl) {
    headers['cache-control'] = 'no-store';
  }
  return headers;
}

/**
 * One Fastify `onSend` hook (OPS-05): every `/api` response, success or problem, carries the
 * security headers and `no-store` by default. No dependency; Caddy adds the web's own set at OPS-01.
 */
export function registerSecurityHeaders(fastify: FastifyInstance): void {
  fastify.addHook('onSend', async (request, reply, payload) => {
    const path = request.url.split('?', 1)[0] ?? '/';
    const headers = securityHeadersFor(path, reply.hasHeader('cache-control'));
    if (headers !== null) {
      void reply.headers(headers);
    }
    return payload;
  });
}

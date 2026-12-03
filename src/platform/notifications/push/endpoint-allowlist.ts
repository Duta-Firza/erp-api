import { isIP } from 'node:net';

/** The push services of the browser vendors (PLT-04, ADR 0013). */
export const DEFAULT_PUSH_HOSTS = [
  'fcm.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
] as const;

export const MAX_ENDPOINT_LENGTH = 1000;

/**
 * Whether a subscription endpoint may be stored (against server-side request forgery): HTTPS, no
 * credentials, no IP address, and a host that is or sits under an allowed push service host.
 */
export function isAllowedPushEndpoint(
  endpoint: string,
  extraHosts: readonly string[] = [],
): boolean {
  if (endpoint.length > MAX_ENDPOINT_LENGTH) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '' || isIP(host) !== 0 || host.endsWith('.')) {
    return false;
  }
  return [...DEFAULT_PUSH_HOSTS, ...extraHosts].some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`),
  );
}

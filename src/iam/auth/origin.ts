const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

type Headers = Readonly<Record<string, string | string[] | undefined>>;

/**
 * CSRF check for state-changing requests (IAM-01): the `Origin` header must be the app's origin. A
 * request without `Origin` passes only with `Sec-Fetch-Site: same-origin`. Safe methods always pass.
 */
export function isOriginAllowed(method: string, headers: Headers, appOrigin: string): boolean {
  if (!STATE_CHANGING_METHODS.has(method.toUpperCase())) {
    return true;
  }
  const origin = single(headers.origin);
  if (origin !== undefined) {
    return origin === appOrigin;
  }
  return single(headers['sec-fetch-site']) === 'same-origin';
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

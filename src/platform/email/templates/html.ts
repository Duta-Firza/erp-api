const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/**
 * An absolute link into the web app (PLT-03: every link in an email is absolute and built from
 * `APP_ORIGIN`). Secret tokens go in the fragment, which browsers never send to a server, so they
 * stay out of server logs and `Referer` headers (IAM-02 clarification).
 */
export function appUrl(
  appOrigin: string,
  path: string,
  fragment?: Readonly<Record<string, string>>,
): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('appUrl() needs an absolute path within the app');
  }
  const url = new URL(path, appOrigin);
  if (url.origin !== appOrigin) {
    throw new Error('appUrl() must stay on APP_ORIGIN');
  }
  if (fragment !== undefined) {
    url.hash = new URLSearchParams(fragment).toString();
  }
  return url.toString();
}

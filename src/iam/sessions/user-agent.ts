/** The device kind behind a session, for an icon (IAM-04). */
export const DEVICE_KINDS = ['desktop', 'mobile', 'tablet', 'unknown'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const BROWSERS = ['Chrome', 'Safari', 'Firefox', 'Edge', 'Samsung Internet'] as const;
export type Browser = (typeof BROWSERS)[number];

export const OPERATING_SYSTEMS = [
  'Android',
  'iOS',
  'Windows',
  'macOS',
  'Linux',
  'ChromeOS',
] as const;
export type OperatingSystem = (typeof OPERATING_SYSTEMS)[number];

export interface Device {
  /** `Chrome · Windows`; `null` when nothing is recognized (the UI shows "Perangkat tidak dikenal"). */
  readonly label: string | null;
  readonly browser: Browser | null;
  readonly os: OperatingSystem | null;
  readonly kind: DeviceKind;
}

const UNKNOWN: Device = { label: null, browser: null, os: null, kind: 'unknown' };

/**
 * A small user-agent parser for the session list (IAM-04): the common browsers (Chrome, Safari,
 * Firefox, Edge, Samsung Internet) and systems (Android, iOS, Windows, macOS, Linux, ChromeOS),
 * parsed at read time. An installed PWA sends its browser's user agent, so it shows as that
 * browser. Order matters: Edge and Samsung Internet also say `Chrome`, and Chrome says `Safari`.
 */
export function parseUserAgent(userAgent: string | null | undefined): Device {
  if (userAgent === null || userAgent === undefined || userAgent.trim() === '') {
    return UNKNOWN;
  }
  const browser = browserOf(userAgent);
  const os = osOf(userAgent);
  if (browser === null && os === null) {
    return UNKNOWN;
  }
  return {
    label: [browser, os].filter((part) => part !== null).join(' · '),
    browser,
    os,
    kind: kindOf(userAgent, os),
  };
}

function browserOf(ua: string): Browser | null {
  if (/SamsungBrowser\//.test(ua)) {
    return 'Samsung Internet';
  }
  if (/\b(Edg|EdgA|EdgiOS|Edge)\//.test(ua)) {
    return 'Edge';
  }
  if (/\b(Firefox|FxiOS)\//.test(ua)) {
    return 'Firefox';
  }
  if (/\b(Chrome|CriOS)\//.test(ua) && !/\b(OPR|OPiOS|YaBrowser|UCBrowser)\//.test(ua)) {
    return 'Chrome';
  }
  if (/\bVersion\/[\d.]+.*\bSafari\//.test(ua) || /\bMobile\/\w+ Safari\//.test(ua)) {
    return 'Safari';
  }
  return null;
}

function osOf(ua: string): OperatingSystem | null {
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) {
    return 'iOS';
  }
  if (/\bAndroid\b/.test(ua)) {
    return 'Android';
  }
  if (/\bWindows (NT|Phone)\b/.test(ua)) {
    return 'Windows';
  }
  if (/\bCrOS\b/.test(ua)) {
    return 'ChromeOS';
  }
  if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) {
    return 'macOS';
  }
  if (/\bLinux\b|\bX11\b/.test(ua)) {
    return 'Linux';
  }
  return null;
}

function kindOf(ua: string, os: OperatingSystem | null): DeviceKind {
  if (/\biPad\b|\bTablet\b/.test(ua)) {
    return 'tablet';
  }
  if (os === 'Android') {
    // Android phones send "Mobile"; tablets leave it out.
    return /\bMobile\b/.test(ua) ? 'mobile' : 'tablet';
  }
  if (/\b(iPhone|iPod)\b|\bMobile\b/.test(ua)) {
    return 'mobile';
  }
  if (os === 'Windows' || os === 'macOS' || os === 'Linux' || os === 'ChromeOS') {
    return 'desktop';
  }
  return 'unknown';
}

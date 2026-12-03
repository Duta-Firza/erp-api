import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import {
  type PushOptions,
  type PushResult,
  type PushSender,
  type PushTarget,
  parseRetryAfter,
} from './push-sender';

/** How long one push request may take. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface VapidConfig {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly subject: string;
}

/**
 * The `webpush` sender (ADR 0013): the `web-push` library encrypts the payload (RFC 8291,
 * `aes128gcm`) and signs the VAPID JWT (RFC 8292); the request itself goes out with `fetch`, without
 * following redirects, so the answer's status and `Retry-After` are read directly. This is the only
 * file that imports the library.
 */
export class WebPushSender implements PushSender {
  readonly enabled = true;
  readonly vapidPublicKey: string;

  constructor(private readonly vapid: VapidConfig) {
    this.vapidPublicKey = vapid.publicKey;
  }

  async send(target: PushTarget, payload: string, options: PushOptions): Promise<PushResult> {
    const details = generateRequestDetails(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      payload,
      {
        vapidDetails: this.vapid,
        TTL: options.ttlSeconds,
        urgency: 'normal',
        topic: options.topic,
        contentEncoding: 'aes128gcm',
      },
    );
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(details.headers)) {
      headers[name] = String(value);
    }
    const response = await fetch(details.endpoint, {
      method: details.method,
      headers,
      body: details.body === null ? null : new Uint8Array(details.body),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => undefined);
    return {
      status: response.status,
      retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
    };
  }
}

/** A new VAPID key pair (`pnpm cli push:vapid-keys`), base64url. */
export function newVapidKeys(): { publicKey: string; privateKey: string } {
  const keys = generateVAPIDKeys();
  return { publicKey: keys.publicKey, privateKey: keys.privateKey };
}

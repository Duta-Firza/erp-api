import { createHash } from 'node:crypto';

/** The parts of a subscription a push needs. The keys are never logged. */
export interface PushTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushOptions {
  readonly ttlSeconds: number;
  /** RFC 8030 `Topic`: at most 32 base64url characters. */
  readonly topic: string;
}

/** What the push service answered. Network errors throw. */
export interface PushResult {
  readonly status: number;
  /** From `Retry-After`, for 429 and 5xx answers. */
  readonly retryAfterSeconds: number | null;
}

/**
 * Sends one encrypted Web Push (PLT-04, ADR 0013). Implementations: `webpush` (the only code that
 * uses the library), `none` when no VAPID keys are set, and a fake in the tests.
 */
export interface PushSender {
  readonly enabled: boolean;
  /** The VAPID public key devices subscribe with, or null when push is off. */
  readonly vapidPublicKey: string | null;
  send(target: PushTarget, payload: string, options: PushOptions): Promise<PushResult>;
}

export const PUSH_SENDER = Symbol('PUSH_SENDER');

/** Push is off: nothing is sent. */
export class NonePushSender implements PushSender {
  readonly enabled = false;
  readonly vapidPublicKey = null;

  async send(): Promise<PushResult> {
    throw new Error('Web Push is not configured');
  }
}

/** A short, stable hash of a VAPID public key, to spot subscriptions made with an older key. */
export function vapidKeyId(publicKey: string): string {
  return createHash('sha256').update(publicKey).digest('base64url').slice(0, 16);
}

/** The RFC 8030 `Topic` of a tag: 32 base64url characters. */
export function topicOf(tag: string): string {
  return createHash('sha256').update(tag).digest('base64url').slice(0, 32);
}

/** `Retry-After` in seconds, from a number of seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now: Date = new Date()): number | null {
  if (value === null || value.trim() === '') {
    return null;
  }
  if (/^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.ceil((date - now.getTime()) / 1000));
}

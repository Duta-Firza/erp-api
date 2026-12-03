import { newVapidKeys } from '../../platform/notifications/push/web-push-sender';

/**
 * `pnpm cli push:vapid-keys` (PLT-04, ADR 0013): prints a new VAPID key pair as environment lines.
 * The private key is a secret: put it in the server's secrets, never in git. Rotating the keys
 * makes every device subscribe again at its next start.
 */
export function runPushVapidKeys(out: (line: string) => void): void {
  const keys = newVapidKeys();
  out(`WEB_PUSH_VAPID_PUBLIC_KEY=${keys.publicKey}`);
  out(`WEB_PUSH_VAPID_PRIVATE_KEY=${keys.privateKey}`);
}

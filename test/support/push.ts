import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A browser-side push subscription: its keys, and the private key to decrypt what it receives. */
export interface TestSubscriptionKeys {
  readonly p256dh: string;
  readonly auth: string;
  /** Decrypts an `aes128gcm` body (RFC 8188, RFC 8291) sent to this subscription. */
  readonly decrypt: (body: Buffer) => string;
}

/** New subscription keys, as a browser makes them (P-256 key pair and a 16-byte auth secret). */
export function newSubscriptionKeys(): TestSubscriptionKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const userAgentPublic = ecdh.getPublicKey();
  const authSecret = randomBytes(16);
  return {
    p256dh: userAgentPublic.toString('base64url'),
    auth: authSecret.toString('base64url'),
    decrypt: (body) => {
      const salt = body.subarray(0, 16);
      const idLength = body.readUInt8(20);
      const serverPublic = body.subarray(21, 21 + idLength);
      const ciphertext = body.subarray(21 + idLength);
      const sharedSecret = ecdh.computeSecret(serverPublic);
      const keyInfo = Buffer.concat([
        Buffer.from('WebPush: info\0'),
        userAgentPublic,
        serverPublic,
      ]);
      const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
      const key = Buffer.from(
        hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
      );
      const nonce = Buffer.from(
        hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
      );
      const decipher = createDecipheriv('aes-128-gcm', key, nonce);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      const padded = Buffer.concat([
        decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
        decipher.final(),
      ]);
      // The last record ends with the delimiter 0x02 and optional zero padding.
      let end = padded.length - 1;
      while (end >= 0 && padded[end] === 0) {
        end -= 1;
      }
      return padded.subarray(0, end).toString('utf8');
    },
  };
}

export interface ReceivedPush {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** A fake push service on localhost: records every request and answers with queued statuses. */
export interface FakePushService {
  readonly url: (path: string) => string;
  readonly received: ReceivedPush[];
  /** The next answers, in order; then `201`. */
  readonly answerWith: (...answers: { status: number; retryAfter?: string }[]) => void;
  readonly close: () => Promise<void>;
}

export async function startFakePushService(): Promise<FakePushService> {
  const received: ReceivedPush[] = [];
  const answers: { status: number; retryAfter?: string }[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      const answer = answers.shift() ?? { status: 201 };
      response.writeHead(
        answer.status,
        answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter },
      );
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    received,
    answerWith: (...next) => {
      answers.push(...next);
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

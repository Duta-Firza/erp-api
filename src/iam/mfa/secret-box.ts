import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** A sealed value: `IV (12 bytes) ‖ ciphertext ‖ tag (16 bytes)` and the ID of the key. */
export interface SealedSecret {
  readonly sealed: Buffer;
  readonly keyId: string;
}

/** Thrown when a sealed value cannot be opened: unknown key, wrong user, or tampered bytes. */
export class SecretBoxError extends Error {
  override readonly name = 'SecretBoxError';
}

/** The first 8 hex characters of SHA-256 of a key: names the key without revealing it. */
export function keyIdOf(key: Uint8Array): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
}

/**
 * AES-256-GCM for TOTP secrets at rest (OPS-05, ADR 0016). Each seal uses a random 12-byte IV and
 * binds the value to its owner with the user ID as additional authenticated data, so a row copied
 * to another user does not open. The previous key (rotation) still opens rows it sealed; new seals
 * always use the current key.
 */
export class SecretBox {
  private readonly keys = new Map<string, Buffer>();
  readonly currentKeyId: string;

  constructor(current: Uint8Array, previous: Uint8Array | null = null) {
    for (const key of [current, previous]) {
      if (key !== null && key.length !== KEY_BYTES) {
        throw new Error('An MFA encryption key must be 32 bytes');
      }
    }
    this.currentKeyId = keyIdOf(current);
    this.keys.set(this.currentKeyId, Buffer.from(current));
    if (previous !== null) {
      const previousId = keyIdOf(previous);
      if (previousId !== this.currentKeyId) {
        this.keys.set(previousId, Buffer.from(previous));
      }
    }
  }

  /** Builds the box from the base64 keys of the environment. */
  static fromBase64(current: string, previous?: string): SecretBox {
    return new SecretBox(
      Buffer.from(current, 'base64'),
      previous === undefined ? null : Buffer.from(previous, 'base64'),
    );
  }

  seal(plaintext: Uint8Array, userId: string): SealedSecret {
    const key = this.keys.get(this.currentKeyId);
    if (key === undefined) {
      throw new Error('The current key is missing');
    }
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      sealed: Buffer.concat([iv, ciphertext, cipher.getAuthTag()]),
      keyId: this.currentKeyId,
    };
  }

  open(sealed: Uint8Array, keyId: string, userId: string): Buffer {
    const key = this.keys.get(keyId);
    if (key === undefined) {
      throw new SecretBoxError(`No key with ID ${keyId} is configured`);
    }
    if (sealed.length <= IV_BYTES + TAG_BYTES) {
      throw new SecretBoxError('The sealed value is too short');
    }
    const bytes = Buffer.from(sealed);
    const iv = bytes.subarray(0, IV_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const ciphertext = bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(userId, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (error) {
      throw new SecretBoxError('The sealed value could not be opened', { cause: error });
    }
  }

  /** Whether a row sealed with `keyId` can be opened (the current or the previous key). */
  knows(keyId: string): boolean {
    return this.keys.has(keyId);
  }
}

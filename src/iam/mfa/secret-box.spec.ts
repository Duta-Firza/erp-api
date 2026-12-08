import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyIdOf, SecretBox, SecretBoxError } from './secret-box';

const USER = '0193d7a0-0000-7000-8000-000000000001';
const OTHER = '0193d7a0-0000-7000-8000-000000000002';

describe('SecretBox (AES-256-GCM, OPS-05)', () => {
  const key = randomBytes(32);
  const secret = randomBytes(20);

  it('seals with a random IV and opens with the same user', () => {
    const box = new SecretBox(key);
    const a = box.seal(secret, USER);
    const b = box.seal(secret, USER);
    expect(a.sealed).toHaveLength(12 + 20 + 16);
    expect(a.sealed.equals(b.sealed)).toBe(false);
    expect(a.keyId).toBe(keyIdOf(key));
    expect(a.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(box.open(a.sealed, a.keyId, USER).equals(secret)).toBe(true);
  });

  it('refuses another user (the user ID is the additional authenticated data)', () => {
    const box = new SecretBox(key);
    const { sealed, keyId } = box.seal(secret, USER);
    expect(() => box.open(sealed, keyId, OTHER)).toThrow(SecretBoxError);
  });

  it('refuses tampered bytes and unknown keys', () => {
    const box = new SecretBox(key);
    const { sealed, keyId } = box.seal(secret, USER);
    const tampered = Buffer.from(sealed);
    tampered[15] = (tampered[15] ?? 0) ^ 1;
    expect(() => box.open(tampered, keyId, USER)).toThrow(SecretBoxError);
    expect(() => box.open(sealed, 'deadbeef', USER)).toThrow(SecretBoxError);
    expect(() => new SecretBox(randomBytes(32)).open(sealed, keyId, USER)).toThrow(SecretBoxError);
  });

  it('opens rows of the previous key during a rotation, and seals with the current one', () => {
    const previous = randomBytes(32);
    const old = new SecretBox(previous).seal(secret, USER);
    const rotated = new SecretBox(key, previous);
    expect(rotated.knows(old.keyId)).toBe(true);
    expect(rotated.open(old.sealed, old.keyId, USER).equals(secret)).toBe(true);
    const resealed = rotated.seal(secret, USER);
    expect(resealed.keyId).toBe(keyIdOf(key));
    expect(new SecretBox(key).open(resealed.sealed, resealed.keyId, USER).equals(secret)).toBe(
      true,
    );
  });

  it('reads base64 keys and refuses keys of the wrong size', () => {
    const box = SecretBox.fromBase64(key.toString('base64'));
    expect(box.currentKeyId).toBe(keyIdOf(key));
    expect(() => new SecretBox(randomBytes(16))).toThrow();
  });
});

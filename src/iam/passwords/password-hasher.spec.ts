import { hash } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import { needsRehash, PasswordHasher } from './password-hasher';

describe('PasswordHasher', () => {
  const hasher = new PasswordHasher();

  it('hashes with argon2id and the OWASP parameters, and verifies', async () => {
    const stored = await hasher.hash('correct horse battery');
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await hasher.verify(stored, 'correct horse battery')).toBe(true);
    expect(await hasher.verify(stored, 'wrong horse battery')).toBe(false);
    expect(needsRehash(stored)).toBe(false);
  });

  it('returns false instead of throwing for an unreadable hash', async () => {
    expect(await hasher.verify('not-a-hash', 'x')).toBe(false);
  });

  it('verifies against a dummy hash for unknown accounts', async () => {
    expect(await hasher.verifyDummy('anything')).toBe(false);
  });

  it('asks for a rehash when the parameters are outdated', async () => {
    const weak = await hash('pw', { memoryCost: 4096, timeCost: 1, parallelism: 1 });
    expect(needsRehash(weak)).toBe(true);
    expect(needsRehash('$argon2i$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA')).toBe(true);
    expect(needsRehash('$2b$12$bcrypt.hash')).toBe(true);
  });
});

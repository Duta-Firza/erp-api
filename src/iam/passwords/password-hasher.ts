import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { type Algorithm, hash, type Options, verify } from '@node-rs/argon2';

/**
 * argon2id with the OWASP Password Storage Cheat Sheet parameters: 19 MiB of memory, 2 iterations,
 * 1 degree of parallelism. Raising them later makes `needsRehash()` true for older hashes, and the
 * next successful login stores a new hash.
 */
export const ARGON2_PARAMETERS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/** `Algorithm.Argon2id`. The package declares a const enum, which isolated modules cannot read. */
const ARGON2ID = 2 as Algorithm;

const OPTIONS: Options = { algorithm: ARGON2ID, ...ARGON2_PARAMETERS };

/** `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>` */
const PHC = /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$/;

@Injectable()
export class PasswordHasher {
  private dummyHash: Promise<string> | undefined;

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  /** False for a wrong password and for a hash that cannot be read. Never throws. */
  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Runs a full verification against a throwaway hash and returns false, so an unknown email takes
   * about as long as a wrong password (IAM-01).
   */
  async verifyDummy(password: string): Promise<false> {
    this.dummyHash ??= this.hash(randomBytes(32).toString('base64url'));
    await this.verify(await this.dummyHash, password);
    return false;
  }

  /** True when the hash is not argon2id with the current parameters. */
  needsRehash(passwordHash: string): boolean {
    return needsRehash(passwordHash);
  }
}

export function needsRehash(passwordHash: string): boolean {
  const match = PHC.exec(passwordHash);
  if (match === null) {
    return true;
  }
  const [, version, memory, time, parallelism] = match.map(Number);
  return (
    version !== 19 ||
    memory !== ARGON2_PARAMETERS.memoryCost ||
    time !== ARGON2_PARAMETERS.timeCost ||
    parallelism !== ARGON2_PARAMETERS.parallelism
  );
}

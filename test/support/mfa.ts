import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { DEVELOPMENT_MFA_ENCRYPTION_KEY } from '../../src/config/env';
import type { DbExecutor } from '../../src/db/db-context';
import { notifications, userMfa, userRecoveryCodes } from '../../src/db/schema';
import { base32Decode } from '../../src/iam/mfa/base32';
import { DEVELOPMENT_TOTP_SECRET } from '../../src/iam/mfa/mfa.service';
import { generateRecoveryCodes, normalizeRecoveryCode } from '../../src/iam/mfa/recovery-codes';
import { SecretBox } from '../../src/iam/mfa/secret-box';
import { generateTotpSecret, hotp, timeStep } from '../../src/iam/mfa/totp';
import { PasswordHasher } from '../../src/iam/passwords/password-hasher';
import { APP_ORIGIN, type InjectResponse, postLogin, sessionTokenFrom, TEST_PASSWORD } from './api';
import { asUser, type TestDb } from './db';

/** The box the test apps use (the development key of `TEST_ENV`). */
export const TEST_SECRET_BOX = SecretBox.fromBase64(DEVELOPMENT_MFA_ENCRYPTION_KEY);

const hasher = new PasswordHasher();

export interface EnabledMfa {
  readonly secret: Buffer;
  readonly recoveryCodes: string[];
  /** The code of the step `offset` steps from now (one either way is accepted). */
  readonly code: (offset?: number, at?: Date) => string;
}

/** Gives a user active 2FA with a fresh secret and, by default, ten recovery codes. */
export async function enableMfa(
  db: DbExecutor,
  userId: string,
  options: { recoveryCodes?: number } = {},
): Promise<EnabledMfa> {
  const secret = generateTotpSecret();
  const { sealed, keyId } = TEST_SECRET_BOX.seal(secret, userId);
  const now = new Date();
  await db.insert(userMfa).values({
    userId,
    status: 'active',
    secretEncrypted: sealed,
    keyId,
    enabledAt: now,
  });
  const recoveryCodes = generateRecoveryCodes(options.recoveryCodes ?? 10);
  if (recoveryCodes.length > 0) {
    await db.insert(userRecoveryCodes).values(
      await Promise.all(
        recoveryCodes.map(async (code) => ({
          userId,
          codeHash: await hasher.hash(normalizeRecoveryCode(code) ?? ''),
        })),
      ),
    );
  }
  return {
    secret,
    recoveryCodes,
    code: (offset = 0, at = new Date()) => hotp(secret, timeStep(at) + offset),
  };
}

/**
 * Signs in a user with 2FA: the password, then a TOTP code of `secret` (the seeded admins'
 * development secret by default). Codes work once, so it tries the current step, then the next and
 * the previous one, which allows three sign-ins of one user per 30 seconds.
 */
export async function signInWithMfa(
  app: NestFastifyApplication,
  email: string,
  password: string = TEST_PASSWORD,
  secret: Buffer = base32Decode(DEVELOPMENT_TOTP_SECRET),
): Promise<string> {
  for (const offset of [0, 1, -1]) {
    const login = await postLogin(app, email, password);
    const challenge = challengeTokenFrom(login);
    if (challenge === undefined) {
      throw new Error(`no 2FA challenge (${login.statusCode}): ${login.body}`);
    }
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers: { origin: APP_ORIGIN },
      cookies: { erp_mfa: challenge },
      payload: { code: hotp(secret, timeStep(new Date()) + offset) },
    });
    const token = sessionTokenFrom(response);
    if (response.statusCode === 200 && token !== undefined) {
      return token;
    }
  }
  throw new Error(`2FA sign-in failed for ${email}`);
}

/** The `erp_mfa` challenge cookie of a login response. */
export function challengeTokenFrom(response: InjectResponse): string | undefined {
  return response.cookies.find((cookie) => cookie.name === 'erp_mfa')?.value || undefined;
}

/** The user's `account.security` notifications' events, oldest first (self context). */
export async function securityEvents(testDb: TestDb, userId: string): Promise<unknown[]> {
  const rows = await asUser(userId, () =>
    testDb.dbContext.withSelf((tx) =>
      tx
        .select({ type: notifications.type, payload: notifications.payload })
        .from(notifications)
        .where(eq(notifications.userId, userId))
        .orderBy(notifications.createdAt),
    ),
  );
  return rows.filter((row) => row.type === 'account.security').map((row) => row.payload);
}

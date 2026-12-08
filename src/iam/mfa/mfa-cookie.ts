import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply } from 'fastify';
import type { AppEnv } from '../../config/env';
import { MFA_CHALLENGE_COOKIE, MFA_CHALLENGE_TTL_SECONDS } from './mfa-challenges';

/** Only the second sign-in step reads it. */
export const MFA_CHALLENGE_COOKIE_PATH = '/api/v1/auth/mfa';

/**
 * `HttpOnly`, `Secure` (unless `COOKIE_SECURE=false` in development), `SameSite=Strict`,
 * `Path=/api/v1/auth/mfa` (OPS-05).
 */
function baseOptions(env: Pick<AppEnv, 'COOKIE_SECURE'>): CookieSerializeOptions {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: MFA_CHALLENGE_COOKIE_PATH,
  };
}

export function setMfaChallengeCookie(
  reply: FastifyReply,
  token: string,
  env: Pick<AppEnv, 'COOKIE_SECURE'>,
): void {
  void reply.setCookie(MFA_CHALLENGE_COOKIE, token, {
    ...baseOptions(env),
    maxAge: MFA_CHALLENGE_TTL_SECONDS,
  });
}

export function clearMfaChallengeCookie(
  reply: FastifyReply,
  env: Pick<AppEnv, 'COOKIE_SECURE'>,
): void {
  void reply.clearCookie(MFA_CHALLENGE_COOKIE, baseOptions(env));
}

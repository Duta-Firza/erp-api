import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply } from 'fastify';
import type { AppEnv } from '../../config/env';
import { SESSION_COOKIE } from './session-token';

/** `HttpOnly`, `Secure` (unless `COOKIE_SECURE=false` in development), `SameSite=Lax`, `Path=/`. */
function baseOptions(env: Pick<AppEnv, 'COOKIE_SECURE'>): CookieSerializeOptions {
  return { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: 'lax', path: '/' };
}

export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  maxAgeSeconds: number,
  env: Pick<AppEnv, 'COOKIE_SECURE'>,
): void {
  void reply.setCookie(SESSION_COOKIE, token, { ...baseOptions(env), maxAge: maxAgeSeconds });
}

export function clearSessionCookie(reply: FastifyReply, env: Pick<AppEnv, 'COOKIE_SECURE'>): void {
  void reply.clearCookie(SESSION_COOKIE, baseOptions(env));
}

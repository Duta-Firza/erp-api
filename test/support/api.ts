import { randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { inject } from 'vitest';
import type { AppEnv } from '../../src/config/env';
import type { DbExecutor } from '../../src/db/db-context';
import type { UserRow, users } from '../../src/db/schema';
import { PasswordHasher } from '../../src/iam/passwords/password-hasher';
import { createTestApp, type TestAppOptions } from './create-test-app';
import { insertUser } from './db';
import { TEST_ENV } from './test-env';

export const APP_ORIGIN = TEST_ENV.APP_ORIGIN;

/** The response type of `app.inject()`. */
export type InjectResponse = Awaited<ReturnType<NestFastifyApplication['inject']>>;
/** A password that passes the password policy. */
export const TEST_PASSWORD = 'correct-horse-battery-staple';

/** The real API on the integration PostgreSQL (or an isolated copy) and Redis. */
export function createApiTestApp(
  options: { databaseUrl?: string; env?: Partial<AppEnv> } & Omit<TestAppOptions, 'env'> = {},
): Promise<NestFastifyApplication> {
  const { databaseUrl, env, ...rest } = options;
  return createTestApp({
    ...rest,
    env: {
      DATABASE_URL: databaseUrl ?? inject('databaseUrl'),
      REDIS_URL: inject('redisUrl'),
      ...env,
    },
  });
}

/**
 * A random private IP (10.0.0.0/8, 16.7 million addresses), so each test has its own per-IP rate
 * limit. It never returns an address of {@link exhaustedIp}, so a test cannot be refused because
 * another test blocked its IP on purpose.
 */
export function randomIp(): string {
  const bytes = randomBytes(3);
  return `10.${bytes[0]}.${bytes[1]}.${bytes[2]}`;
}

/**
 * A random IP for tests that exhaust a per-IP limit on purpose (198.18.0.0/15, the benchmarking
 * range), which {@link randomIp} never returns.
 */
export function exhaustedIp(): string {
  const bytes = randomBytes(3);
  return `198.${18 + ((bytes[0] ?? 0) % 2)}.${bytes[1]}.${bytes[2]}`;
}

const hasher = new PasswordHasher();

/** Inserts an active user with `password` (default {@link TEST_PASSWORD}). */
export async function insertUserWithPassword(
  db: DbExecutor,
  values: Partial<typeof users.$inferInsert> = {},
  password: string = TEST_PASSWORD,
): Promise<UserRow> {
  return insertUser(db, { passwordHash: await hasher.hash(password), ...values });
}

export function postLogin(
  app: NestFastifyApplication,
  email: string,
  password: string,
  remoteAddress: string = randomIp(),
): Promise<InjectResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    remoteAddress,
    headers: { origin: APP_ORIGIN },
    payload: { email, password },
  });
}

/** The `erp_session` value from a response's Set-Cookie header. */
export function sessionTokenFrom(response: InjectResponse): string | undefined {
  return response.cookies.find((cookie) => cookie.name === 'erp_session')?.value || undefined;
}

/** Signs in and returns the session token. Fails the test when login does not succeed. */
export async function signIn(
  app: NestFastifyApplication,
  email: string,
  password: string = TEST_PASSWORD,
): Promise<string> {
  const response = await postLogin(app, email, password);
  const token = sessionTokenFrom(response);
  if (response.statusCode !== 200 || token === undefined) {
    throw new Error(`login failed with ${response.statusCode}: ${response.body}`);
  }
  return token;
}

/** Sends a request as the signed-in session, from the app's origin. */
export function asSession(
  app: NestFastifyApplication,
  token: string,
  request: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    url: string;
    payload?: unknown;
    headers?: Record<string, string>;
  },
): Promise<InjectResponse> {
  return app.inject({
    method: request.method,
    url: request.url,
    cookies: { erp_session: token },
    headers: { origin: APP_ORIGIN, ...request.headers },
    ...(request.payload === undefined ? {} : { payload: request.payload as object }),
  });
}

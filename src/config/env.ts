import { z } from 'zod';

const nodeEnv = z.enum(['development', 'test', 'production']).default('development');
const logLevel = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');
const postgresUrl = z.url({
  protocol: /^postgres(ql)?$/,
  error: 'must be a postgres:// or postgresql:// URL',
});
const redisUrl = z.url({ protocol: /^rediss?$/, error: 'must be a redis:// or rediss:// URL' });
const origin = z
  .url({ protocol: /^https?$/, error: 'must be an http:// or https:// origin' })
  .refine((value) => new URL(value).origin === value, {
    error: 'must be an origin only (scheme, host and port), without a path or trailing slash',
  });
const positiveInt = (fallback: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
/**
 * Fastify's `trustProxy`: `true`, `false`, a number of hops, or a comma-separated list of proxy
 * addresses or CIDR ranges (for example the Docker network of the Caddy container).
 */
const trustProxy = z
  .string()
  .default('false')
  .transform((value): boolean | number | string => {
    if (value === 'true' || value === 'false') {
      return value === 'true';
    }
    return /^\d+$/.test(value) ? Number(value) : value;
  });

/**
 * Every environment variable the API, the worker and the scripts read. The API and the worker
 * validate {@link appEnvSchema}; `pnpm db:migrate` validates {@link migrationEnvSchema}.
 */
export const envSchema = z.object({
  NODE_ENV: nodeEnv,
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: logLevel,
  /** Runtime connection. Must use the runtime role (erp_app). */
  DATABASE_URL: postgresUrl,
  /** Owner connection for migrations only (erp_owner). The API and the worker never use it. */
  DATABASE_MIGRATION_URL: postgresUrl.optional(),
  REDIS_URL: redisUrl,
  /** The web app's origin. State-changing requests from any other origin are refused (CSRF). */
  APP_ORIGIN: origin,
  /** `Secure` flag of the session cookie. Only local HTTP development may turn it off. */
  COOKIE_SECURE: z.stringbool().default(true),
  /** Fastify `trustProxy`, so the client IP comes from `X-Forwarded-For` behind Caddy. */
  TRUST_PROXY: trustProxy,
  /** A session ends after this many days without a request (sliding expiry). */
  SESSION_IDLE_DAYS: positiveInt(30, 365),
  /** A session ends this many days after login, whatever its activity. */
  SESSION_MAX_DAYS: positiveInt(90, 3650),
  /** Failed logins for one email, within the window, before the email is locked. */
  LOGIN_MAX_FAILURES_PER_EMAIL: positiveInt(5, 1000),
  /** Failed logins from one IP, within the window, before the IP is blocked for the window. */
  LOGIN_MAX_FAILURES_PER_IP: positiveInt(20, 100_000),
  /** Length of the failed-login counting window, in minutes. */
  LOGIN_FAILURE_WINDOW_MINUTES: positiveInt(15, 1440),
  /** How long a locked email stays locked, in minutes. */
  LOGIN_LOCKOUT_MINUTES: positiveInt(15, 1440),
});

export const appEnvSchema = envSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
    ctx.addIssue({
      code: 'custom',
      path: ['COOKIE_SECURE'],
      message: 'must not be false in production: the session cookie must be Secure',
    });
  }
  if (env.SESSION_IDLE_DAYS > env.SESSION_MAX_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['SESSION_IDLE_DAYS'],
      message: 'must not be greater than SESSION_MAX_DAYS',
    });
  }
  if (
    env.DATABASE_MIGRATION_URL !== undefined &&
    usernameOf(env.DATABASE_URL) === usernameOf(env.DATABASE_MIGRATION_URL)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message:
        'must use the runtime role, not the migration role from DATABASE_MIGRATION_URL. ' +
        'The app must never connect as the database owner.',
    });
  }
});

export const migrationEnvSchema = envSchema
  .pick({ NODE_ENV: true, LOG_LEVEL: true, DATABASE_MIGRATION_URL: true })
  .required({ DATABASE_MIGRATION_URL: true });

export type AppEnv = z.output<typeof appEnvSchema>;
export type MigrationEnv = z.output<typeof migrationEnvSchema>;

/** Thrown when the environment is invalid. The message lists every problem but never a value. */
export class ConfigValidationError extends Error {
  override readonly name = 'ConfigValidationError';

  constructor(readonly problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

/**
 * Validates environment variables against a schema. Empty strings count as unset, so `PORT=` in a
 * `.env` file falls back to the default instead of failing with a confusing number error.
 */
export function parseEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  source: Readonly<Record<string, string | undefined>> = process.env,
): z.output<TSchema> {
  const input: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== '') {
      input[key] = value;
    }
  }

  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  const problems = result.error.issues.map((issue) => {
    const key = issue.path.map(String).join('.') || '(root)';
    const missing = issue.code === 'invalid_type' && !(key in input);
    return `${key}: ${missing ? 'is required' : issue.message}`;
  });
  throw new ConfigValidationError(problems);
}

function usernameOf(url: string): string {
  return decodeURIComponent(new URL(url).username);
}

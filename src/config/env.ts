import { z } from 'zod';
import { PRODUCT_FULL_NAME } from '../platform/branding/product';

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
const port = (fallback: number) => z.coerce.number().int().min(1).max(65_535).default(fallback);
/** `Name <address>` or a bare address, as nodemailer accepts it in `from`. */
const mailFrom = z
  .string()
  .trim()
  .regex(/^(?:[^<>@]*<[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/, {
    error: 'must be an address or "Name <address>"',
  });
const positiveInt = (fallback: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
/** A 32-byte key in base64 (`openssl rand -base64 32`), for AES-256-GCM (OPS-05). */
const aes256Key = z
  .string()
  .trim()
  .refine((value) => isBase64Key(value, 32), {
    error: 'must be 32 random bytes in base64 (openssl rand -base64 32)',
  });
/** A share between 0 and 1 (Sentry sample rates). */
const rate = (fallback: number) => z.coerce.number().min(0).max(1).default(fallback);
/** A Sentry DSN: `https://<key>@<host>/<project>`. A secret-free public key, still never logged. */
const sentryDsn = z
  .url({ protocol: /^https?$/, error: 'must be a Sentry DSN (https://<key>@<host>/<project>)' })
  .refine((value) => new URL(value).username !== '', {
    error: 'must be a Sentry DSN (https://<key>@<host>/<project>)',
  });
/** Where the deployment runs: shown on "Status sistem", in every log line and in Sentry (OPS-04). */
export const APP_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];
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
  PORT: port(3000),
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
  /** SMTP server of the email worker (PLT-03). Outside production it defaults to `localhost`. */
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: port(1025),
  /** `true`: TLS from the start (port 465). `false`: plain, upgraded with STARTTLS when offered. */
  SMTP_SECURE: z.stringbool().default(false),
  /** SMTP credentials. Set both or neither. */
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  /** Sender of every email, `Name <address>`. Has a development default outside production. */
  MAIL_FROM: mailFrom.optional(),
  /**
   * S3-compatible object storage (PLT-02, ADR 0008). Browsers upload and download with presigned
   * URLs on this endpoint, so it must be reachable from them. Outside production it defaults to
   * the local Garage.
   */
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  S3_REGION: z.string().trim().min(1).default('garage'),
  S3_BUCKET: z.string().trim().min(3).max(63).default('erp'),
  /** Keys of the bucket. Without them, uploads and logo URLs are unavailable. */
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** Path-style addressing (`<endpoint>/<bucket>/<key>`): true for Garage. */
  S3_FORCE_PATH_STYLE: z.stringbool().default(true),
  /**
   * Reverse geocoding (ATT-05, ADR 0012): `geoapify`, `nominatim` (a self-hosted instance only) or
   * `none`. Defaults to `geoapify` when `GEOCODER_API_KEY` is set, else `none`.
   */
  GEOCODER_PROVIDER: z.enum(['geoapify', 'nominatim', 'none']).optional(),
  /** The Geoapify API key. A secret: never logged, sent in the `x-api-key` header. */
  GEOCODER_API_KEY: z.string().trim().min(1).optional(),
  /** The self-hosted Nominatim base URL (required for `nominatim`), or another Geoapify base URL. */
  GEOCODER_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** Provider calls per second across all workers (the queue's limiter). */
  GEOCODER_RATE_PER_SECOND: positiveInt(2, 50),
  /**
   * Web Push (PLT-04, ADR 0013): the VAPID key pair (base64url, from `pnpm cli push:vapid-keys`).
   * Set both or neither; without them push is off and everything else works. The private key is a
   * secret.
   */
  WEB_PUSH_VAPID_PUBLIC_KEY: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{87}$/, { error: 'must be a base64url P-256 public key (87 chars)' })
    .optional(),
  WEB_PUSH_VAPID_PRIVATE_KEY: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{43}$/, { error: 'must be a base64url P-256 private key (43 chars)' })
    .optional(),
  /**
   * The VAPID contact: a `mailto:` or `https:` URL, never localhost. Defaults to the `MAIL_FROM`
   * address (PLT-04, open question 9).
   */
  WEB_PUSH_SUBJECT: z
    .string()
    .trim()
    .refine(isVapidSubject, { error: 'must be a mailto: or https: URL, not localhost' })
    .optional(),
  /** Extra push service hosts, comma-separated, on top of the built-in allowlist (PLT-04). */
  WEB_PUSH_ALLOWED_HOSTS: z
    .string()
    .trim()
    .transform((value) =>
      value
        .split(',')
        .map((host) => host.trim().toLowerCase())
        .filter((host) => host !== ''),
    )
    .refine((hosts) => hosts.every((host) => /^[a-z0-9.-]+$/.test(host)), {
      error: 'must be a comma-separated list of host names',
    })
    .optional(),
  /**
   * The key that encrypts TOTP secrets at rest (OPS-05, ADR 0016): 32 bytes in base64. A secret,
   * required in production and backed up apart from the database: losing it disables every 2FA.
   * Development and test use {@link DEVELOPMENT_MFA_ENCRYPTION_KEY}.
   */
  MFA_ENCRYPTION_KEY: aes256Key.optional(),
  /** The previous key during a rotation: it still opens rows it sealed (`pnpm cli mfa:rotate-key`). */
  MFA_ENCRYPTION_KEY_PREVIOUS: aes256Key.optional(),
  /**
   * Require 2FA for admin roles (OPS-05). `false` is for local experiments only and is refused in
   * production.
   */
  MFA_ENFORCE_FOR_ADMINS: z.stringbool().default(true),
  /**
   * Serve Swagger UI and the OpenAPI JSON at `/api/docs` (OPS-05). Defaults to on outside
   * production and off in production, so the full API surface is not published.
   */
  API_DOCS_ENABLED: z.stringbool().optional(),
  /**
   * OPS-04: `development`, `test`, `staging` or `production`. Defaults to `NODE_ENV`; staging runs
   * with `NODE_ENV=production` and `APP_ENVIRONMENT=staging`.
   */
  APP_ENVIRONMENT: z.enum(APP_ENVIRONMENTS).optional(),
  /** The git SHA of the build, set by the image build (OPS-01). Unset locally. */
  APP_RELEASE: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, { error: 'must be a git SHA or a short release name' })
    .optional(),
  /** The Sentry DSN of the API and the worker (ADR 0015). Without it the SDK stays off. */
  SENTRY_DSN: sentryDsn.optional(),
  /** Overrides the Sentry environment (default `APP_ENVIRONMENT`). */
  SENTRY_ENVIRONMENT: z.string().trim().min(1).max(64).optional(),
  /** Overrides the Sentry release (default `erp-api@<APP_RELEASE>`). */
  SENTRY_RELEASE: z.string().trim().min(1).max(200).optional(),
  /** The share of error events sent. */
  SENTRY_SAMPLE_RATE: rate(1),
  /** Performance tracing of the API and the worker. Off by default. */
  SENTRY_TRACES_SAMPLE_RATE: rate(0),
  /** The browser project's DSN, handed to the web by `GET /api/v1/client-config`. */
  SENTRY_WEB_DSN: sentryDsn.optional(),
  /** Browser tracing, handed to the web with the DSN. Off by default. */
  SENTRY_WEB_TRACES_SAMPLE_RATE: rate(0),
  /** OPS-07: a request slower than this, in milliseconds, is logged as "slow request". */
  SLOW_REQUEST_MS: positiveInt(1000, 60_000),
  /** OPS-07: a database query slower than this, in milliseconds, is logged as "slow query". */
  SLOW_QUERY_MS: positiveInt(500, 60_000),
});

/**
 * The development and test key for TOTP secrets: the bytes of `bilo-dev-mfa-encryption-key-0001`.
 * Published, so never used in production (the key is required there).
 */
export const DEVELOPMENT_MFA_ENCRYPTION_KEY = Buffer.from(
  'bilo-dev-mfa-encryption-key-0001',
  'utf8',
).toString('base64');

/** Outside production, emails go to the local Mailpit with this sender unless configured. */
export const DEVELOPMENT_SMTP_HOST = 'localhost';
export const DEVELOPMENT_MAIL_FROM = `${PRODUCT_FULL_NAME} <no-reply@example.test>`;
/** Outside production, object storage is the local Garage unless configured. */
export const DEVELOPMENT_S3_ENDPOINT = 'http://localhost:3900';

export const appEnvSchema = envSchema
  .superRefine((env, ctx) => {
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
    if (env.NODE_ENV === 'production' && !env.MFA_ENFORCE_FOR_ADMINS) {
      ctx.addIssue({
        code: 'custom',
        path: ['MFA_ENFORCE_FOR_ADMINS'],
        message: 'must not be false in production: admin roles require 2FA',
      });
    }
    if (
      env.MFA_ENCRYPTION_KEY_PREVIOUS !== undefined &&
      env.MFA_ENCRYPTION_KEY_PREVIOUS === env.MFA_ENCRYPTION_KEY
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['MFA_ENCRYPTION_KEY_PREVIOUS'],
        message: 'must differ from MFA_ENCRYPTION_KEY',
      });
    }
    if (env.NODE_ENV === 'production') {
      for (const key of [
        'SMTP_HOST',
        'MAIL_FROM',
        'S3_ENDPOINT',
        'S3_ACCESS_KEY_ID',
        'S3_SECRET_ACCESS_KEY',
        'MFA_ENCRYPTION_KEY',
      ] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'is required in production' });
        }
      }
    }
    if ((env.S3_ACCESS_KEY_ID === undefined) !== (env.S3_SECRET_ACCESS_KEY === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [env.S3_ACCESS_KEY_ID === undefined ? 'S3_ACCESS_KEY_ID' : 'S3_SECRET_ACCESS_KEY'],
        message: 'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together',
      });
    }
    const geocoder =
      env.GEOCODER_PROVIDER ?? (env.GEOCODER_API_KEY === undefined ? 'none' : 'geoapify');
    if (geocoder === 'geoapify' && env.GEOCODER_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEOCODER_API_KEY'],
        message: 'is required when GEOCODER_PROVIDER is geoapify',
      });
    }
    if (geocoder === 'nominatim' && env.GEOCODER_URL === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEOCODER_URL'],
        message: 'is required when GEOCODER_PROVIDER is nominatim (a self-hosted instance)',
      });
    }
    if (
      geocoder === 'nominatim' &&
      env.GEOCODER_URL !== undefined &&
      isPublicNominatim(env.GEOCODER_URL)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEOCODER_URL'],
        message: 'must not be the public OpenStreetMap Nominatim service (its usage policy)',
      });
    }
    if (
      (env.WEB_PUSH_VAPID_PUBLIC_KEY === undefined) !==
      (env.WEB_PUSH_VAPID_PRIVATE_KEY === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [
          env.WEB_PUSH_VAPID_PUBLIC_KEY === undefined
            ? 'WEB_PUSH_VAPID_PUBLIC_KEY'
            : 'WEB_PUSH_VAPID_PRIVATE_KEY',
        ],
        message: 'WEB_PUSH_VAPID_PUBLIC_KEY and WEB_PUSH_VAPID_PRIVATE_KEY must be set together',
      });
    }
    if ((env.SMTP_USER === undefined) !== (env.SMTP_PASSWORD === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [env.SMTP_USER === undefined ? 'SMTP_USER' : 'SMTP_PASSWORD'],
        message: 'SMTP_USER and SMTP_PASSWORD must be set together',
      });
    }
  })
  .transform((env) => ({
    ...env,
    SMTP_HOST: env.SMTP_HOST ?? DEVELOPMENT_SMTP_HOST,
    MAIL_FROM: env.MAIL_FROM ?? DEVELOPMENT_MAIL_FROM,
    S3_ENDPOINT: env.S3_ENDPOINT ?? DEVELOPMENT_S3_ENDPOINT,
    GEOCODER_PROVIDER:
      env.GEOCODER_PROVIDER ?? (env.GEOCODER_API_KEY === undefined ? 'none' : 'geoapify'),
    MFA_ENCRYPTION_KEY: env.MFA_ENCRYPTION_KEY ?? DEVELOPMENT_MFA_ENCRYPTION_KEY,
    API_DOCS_ENABLED: env.API_DOCS_ENABLED ?? env.NODE_ENV !== 'production',
    APP_ENVIRONMENT: env.APP_ENVIRONMENT ?? env.NODE_ENV,
  }));

/** Whether `value` is canonical base64 of exactly `bytes` bytes. */
function isBase64Key(value: string, bytes: number): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === bytes && decoded.toString('base64') === value;
}

/** A VAPID subject (RFC 8292): a `mailto:` or `https:` URL that is not localhost. */
function isVapidSubject(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'mailto:' || url.protocol === 'https:') &&
      url.hostname !== 'localhost' &&
      !/@localhost$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** The address inside `Name <address>` or a bare address. */
export function mailAddressOf(from: string): string {
  return /<([^>]+)>/.exec(from)?.[1] ?? from;
}

/** The public OSM Nominatim, which ATT-05 must not use. */
function isPublicNominatim(url: string): boolean {
  return new URL(url).hostname.endsWith('nominatim.openstreetmap.org');
}

/**
 * The settings `src/monitoring/instrument.ts` needs before anything else is imported (OPS-04). The
 * entrypoints validate the full environment right after; an invalid one stops them there.
 */
export const monitoringEnvSchema = envSchema
  .pick({
    NODE_ENV: true,
    APP_ENVIRONMENT: true,
    APP_RELEASE: true,
    SENTRY_DSN: true,
    SENTRY_ENVIRONMENT: true,
    SENTRY_RELEASE: true,
    SENTRY_SAMPLE_RATE: true,
    SENTRY_TRACES_SAMPLE_RATE: true,
  })
  .transform((env) => ({ ...env, APP_ENVIRONMENT: env.APP_ENVIRONMENT ?? env.NODE_ENV }));

export type MonitoringEnv = z.output<typeof monitoringEnvSchema>;

/** The monitoring settings from `process.env`, or `null` when they are invalid. */
export function readMonitoringEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): MonitoringEnv | null {
  try {
    return parseEnv(monitoringEnvSchema, source);
  } catch {
    return null;
  }
}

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

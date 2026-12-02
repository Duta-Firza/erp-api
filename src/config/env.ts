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
});

export const appEnvSchema = envSchema.superRefine((env, ctx) => {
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

import { describe, expect, it } from 'vitest';
import { appEnvSchema, ConfigValidationError, migrationEnvSchema, parseEnv } from './env';

const validEnv = {
  DATABASE_URL: 'postgres://erp_app:secret-app@localhost:5432/erp',
  REDIS_URL: 'redis://localhost:6379',
};

function problemsOf(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error('expected a ConfigValidationError');
}

describe('parseEnv(appEnvSchema)', () => {
  it('applies defaults for optional variables', () => {
    expect(parseEnv(appEnvSchema, validEnv)).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      LOG_LEVEL: 'info',
      ...validEnv,
    });
  });

  it('coerces PORT and keeps explicit values', () => {
    const env = parseEnv(appEnvSchema, {
      ...validEnv,
      NODE_ENV: 'production',
      PORT: '8080',
      LOG_LEVEL: 'warn',
    });
    expect(env).toMatchObject({ NODE_ENV: 'production', PORT: 8080, LOG_LEVEL: 'warn' });
  });

  it('treats empty strings as unset', () => {
    expect(parseEnv(appEnvSchema, { ...validEnv, PORT: '', LOG_LEVEL: '' })).toMatchObject({
      PORT: 3000,
      LOG_LEVEL: 'info',
    });
  });

  it('ignores unrelated variables', () => {
    expect(parseEnv(appEnvSchema, { ...validEnv, HOME: '/home/me' })).not.toHaveProperty('HOME');
  });

  it('lists every missing required variable', () => {
    expect(problemsOf(() => parseEnv(appEnvSchema, {}))).toEqual([
      'DATABASE_URL: is required',
      'REDIS_URL: is required',
    ]);
  });

  it('rejects invalid values with a readable message', () => {
    const problems = problemsOf(() =>
      parseEnv(appEnvSchema, {
        ...validEnv,
        NODE_ENV: 'staging',
        PORT: '70000',
        DATABASE_URL: 'mysql://user:pw@localhost/erp',
        REDIS_URL: 'http://localhost:6379',
      }),
    );
    expect(problems).toHaveLength(4);
    expect(problems[0]).toMatch(/^NODE_ENV: /);
    expect(problems[1]).toMatch(/^PORT: /);
    expect(problems).toContain('DATABASE_URL: must be a postgres:// or postgresql:// URL');
    expect(problems).toContain('REDIS_URL: must be a redis:// or rediss:// URL');
  });

  it('never includes values (secrets) in the error message', () => {
    const run = () =>
      parseEnv(appEnvSchema, { DATABASE_URL: 'not a url with secret-password', REDIS_URL: 'x' });
    expect(run).toThrow(ConfigValidationError);
    expect(run).toThrow(/^Invalid environment configuration:\n {2}- DATABASE_URL: /);
    expect(run).not.toThrow(/secret-password/);
  });

  it('refuses a runtime connection that uses the migration (owner) role', () => {
    const problems = problemsOf(() =>
      parseEnv(appEnvSchema, {
        ...validEnv,
        DATABASE_URL: 'postgres://erp_owner:pw@localhost:5432/erp',
        DATABASE_MIGRATION_URL: 'postgres://erp_owner:pw@localhost:5432/erp',
      }),
    );
    expect(problems).toEqual([expect.stringMatching(/^DATABASE_URL: must use the runtime role/)]);
  });

  it('accepts distinct runtime and migration roles', () => {
    const env = parseEnv(appEnvSchema, {
      ...validEnv,
      DATABASE_MIGRATION_URL: 'postgres://erp_owner:pw@localhost:5432/erp',
    });
    expect(env.DATABASE_MIGRATION_URL).toBe('postgres://erp_owner:pw@localhost:5432/erp');
  });
});

describe('parseEnv(migrationEnvSchema)', () => {
  it('requires only DATABASE_MIGRATION_URL', () => {
    expect(
      parseEnv(migrationEnvSchema, {
        DATABASE_MIGRATION_URL: 'postgresql://erp_owner:pw@localhost:5432/erp',
      }),
    ).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      DATABASE_MIGRATION_URL: 'postgresql://erp_owner:pw@localhost:5432/erp',
    });
  });

  it('fails when DATABASE_MIGRATION_URL is missing', () => {
    expect(problemsOf(() => parseEnv(migrationEnvSchema, validEnv))).toEqual([
      'DATABASE_MIGRATION_URL: is required',
    ]);
  });
});

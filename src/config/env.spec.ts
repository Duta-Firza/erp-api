import { describe, expect, it } from 'vitest';
import { appEnvSchema, ConfigValidationError, migrationEnvSchema, parseEnv } from './env';

const validEnv = {
  DATABASE_URL: 'postgres://erp_app:secret-app@localhost:5432/erp',
  REDIS_URL: 'redis://localhost:6379',
  APP_ORIGIN: 'http://localhost:5173',
};

const defaults = {
  NODE_ENV: 'development',
  PORT: 3000,
  LOG_LEVEL: 'info',
  COOKIE_SECURE: true,
  TRUST_PROXY: false,
  SESSION_IDLE_DAYS: 30,
  SESSION_MAX_DAYS: 90,
  LOGIN_MAX_FAILURES_PER_EMAIL: 5,
  LOGIN_MAX_FAILURES_PER_IP: 20,
  LOGIN_FAILURE_WINDOW_MINUTES: 15,
  LOGIN_LOCKOUT_MINUTES: 15,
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
    expect(parseEnv(appEnvSchema, validEnv)).toEqual({ ...defaults, ...validEnv });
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
      'APP_ORIGIN: is required',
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
      parseEnv(appEnvSchema, {
        ...validEnv,
        DATABASE_URL: 'not a url with secret-password',
        REDIS_URL: 'x',
      });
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

describe('session and login settings', () => {
  it('refuses COOKIE_SECURE=false in production only', () => {
    expect(parseEnv(appEnvSchema, { ...validEnv, COOKIE_SECURE: 'false' }).COOKIE_SECURE).toBe(
      false,
    );
    expect(
      problemsOf(() =>
        parseEnv(appEnvSchema, { ...validEnv, NODE_ENV: 'production', COOKIE_SECURE: 'false' }),
      ),
    ).toEqual([
      'COOKIE_SECURE: must not be false in production: the session cookie must be Secure',
    ]);
  });

  it('requires APP_ORIGIN to be a bare origin', () => {
    for (const value of ['http://localhost:5173/', 'https://erp.example.com/app', 'ftp://x']) {
      expect(problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, APP_ORIGIN: value }))).toEqual([
        expect.stringMatching(/^APP_ORIGIN: /),
      ]);
    }
    expect(
      parseEnv(appEnvSchema, { ...validEnv, APP_ORIGIN: 'https://erp.example.com' }),
    ).toMatchObject({ APP_ORIGIN: 'https://erp.example.com' });
  });

  it('refuses an idle timeout longer than the maximum lifetime', () => {
    expect(
      problemsOf(() =>
        parseEnv(appEnvSchema, { ...validEnv, SESSION_IDLE_DAYS: '100', SESSION_MAX_DAYS: '90' }),
      ),
    ).toEqual(['SESSION_IDLE_DAYS: must not be greater than SESSION_MAX_DAYS']);
  });

  it.each([
    ['true', true],
    ['false', false],
    ['1', 1],
    ['10.0.0.0/8, 172.16.0.0/12', '10.0.0.0/8, 172.16.0.0/12'],
  ])('parses TRUST_PROXY=%s', (value, expected) => {
    expect(parseEnv(appEnvSchema, { ...validEnv, TRUST_PROXY: value }).TRUST_PROXY).toEqual(
      expected,
    );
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

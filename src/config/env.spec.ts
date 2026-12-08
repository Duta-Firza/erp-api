import { describe, expect, it } from 'vitest';
import { appEnvSchema, ConfigValidationError, migrationEnvSchema, parseEnv } from './env';

const validEnv = {
  DATABASE_URL: 'postgres://erp_app:secret-app@localhost:5432/erp',
  REDIS_URL: 'redis://localhost:6379',
  APP_ORIGIN: 'http://localhost:5173',
};

/** Production needs an SMTP server and a sender. */
const productionMail = {
  SMTP_HOST: 'smtp.example.com',
  MAIL_FROM: 'no-reply@example.com',
  S3_ENDPOINT: 'https://storage.example.com',
  S3_ACCESS_KEY_ID: 'GK0123',
  S3_SECRET_ACCESS_KEY: 'storage-secret',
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
  SMTP_HOST: 'localhost',
  SMTP_PORT: 1025,
  SMTP_SECURE: false,
  MAIL_FROM: 'BILO by Duta Firza <no-reply@example.test>',
  S3_ENDPOINT: 'http://localhost:3900',
  S3_REGION: 'garage',
  S3_BUCKET: 'erp',
  S3_FORCE_PATH_STYLE: true,
  GEOCODER_PROVIDER: 'none',
  GEOCODER_RATE_PER_SECOND: 2,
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
      ...productionMail,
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
        parseEnv(appEnvSchema, {
          ...validEnv,
          ...productionMail,
          NODE_ENV: 'production',
          COOKIE_SECURE: 'false',
        }),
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

describe('email settings', () => {
  const production = {
    ...validEnv,
    ...productionMail,
    NODE_ENV: 'production',
    SMTP_HOST: 'smtp.example.com',
    MAIL_FROM: 'BILO by Duta Firza <no-reply@example.com>',
  };

  it('requires SMTP_HOST and MAIL_FROM in production only', () => {
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, NODE_ENV: 'production' })),
    ).toEqual([
      'SMTP_HOST: is required in production',
      'MAIL_FROM: is required in production',
      'S3_ENDPOINT: is required in production',
      'S3_ACCESS_KEY_ID: is required in production',
      'S3_SECRET_ACCESS_KEY: is required in production',
    ]);
    expect(parseEnv(appEnvSchema, production)).toMatchObject({
      SMTP_HOST: 'smtp.example.com',
      MAIL_FROM: 'BILO by Duta Firza <no-reply@example.com>',
    });
  });

  it('parses the port, TLS flag and credentials', () => {
    expect(
      parseEnv(appEnvSchema, {
        ...production,
        SMTP_PORT: '465',
        SMTP_SECURE: 'true',
        SMTP_USER: 'mailer',
        SMTP_PASSWORD: 'smtp-secret',
      }),
    ).toMatchObject({
      SMTP_PORT: 465,
      SMTP_SECURE: true,
      SMTP_USER: 'mailer',
      SMTP_PASSWORD: 'smtp-secret',
    });
  });

  it('needs SMTP_USER and SMTP_PASSWORD together', () => {
    expect(problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, SMTP_USER: 'mailer' }))).toEqual([
      'SMTP_PASSWORD: SMTP_USER and SMTP_PASSWORD must be set together',
    ]);
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, SMTP_PASSWORD: 'smtp-secret' })),
    ).toEqual(['SMTP_USER: SMTP_USER and SMTP_PASSWORD must be set together']);
  });

  it.each(['no-reply@example.com', 'BILO by Duta Firza <no-reply@example.com>'])(
    'accepts MAIL_FROM=%s',
    (value) => {
      expect(parseEnv(appEnvSchema, { ...validEnv, MAIL_FROM: value }).MAIL_FROM).toBe(value);
    },
  );

  it.each(['no-reply', 'BILO by Duta Firza', 'BILO <no-reply>'])(
    'refuses MAIL_FROM=%s',
    (value) => {
      expect(problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, MAIL_FROM: value }))).toEqual([
        'MAIL_FROM: must be an address or "Name <address>"',
      ]);
    },
  );
});

describe('storage settings', () => {
  it('defaults to the local Garage outside production', () => {
    expect(parseEnv(appEnvSchema, validEnv)).toMatchObject({
      S3_ENDPOINT: 'http://localhost:3900',
      S3_REGION: 'garage',
      S3_BUCKET: 'erp',
      S3_FORCE_PATH_STYLE: true,
    });
  });

  it('needs both keys or neither', () => {
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, S3_ACCESS_KEY_ID: 'GK0123' })),
    ).toEqual([
      'S3_SECRET_ACCESS_KEY: S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together',
    ]);
  });

  it('parses path-style addressing', () => {
    expect(
      parseEnv(appEnvSchema, { ...validEnv, S3_FORCE_PATH_STYLE: 'false' }).S3_FORCE_PATH_STYLE,
    ).toBe(false);
  });
});

describe('reverse geocoding settings (ATT-05)', () => {
  it('uses no provider without a key, and Geoapify with one', () => {
    expect(parseEnv(appEnvSchema, validEnv).GEOCODER_PROVIDER).toBe('none');
    expect(parseEnv(appEnvSchema, { ...validEnv, GEOCODER_API_KEY: 'key' }).GEOCODER_PROVIDER).toBe(
      'geoapify',
    );
    expect(
      parseEnv(appEnvSchema, {
        ...validEnv,
        GEOCODER_API_KEY: 'key',
        GEOCODER_PROVIDER: 'none',
      }).GEOCODER_PROVIDER,
    ).toBe('none');
  });

  it('needs a key for Geoapify and a self-hosted URL for Nominatim', () => {
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, GEOCODER_PROVIDER: 'geoapify' })),
    ).toEqual(['GEOCODER_API_KEY: is required when GEOCODER_PROVIDER is geoapify']);
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, GEOCODER_PROVIDER: 'nominatim' })),
    ).toEqual([
      'GEOCODER_URL: is required when GEOCODER_PROVIDER is nominatim (a self-hosted instance)',
    ]);
    expect(
      problemsOf(() =>
        parseEnv(appEnvSchema, {
          ...validEnv,
          GEOCODER_PROVIDER: 'nominatim',
          GEOCODER_URL: 'https://nominatim.openstreetmap.org',
        }),
      ),
    ).toEqual([
      'GEOCODER_URL: must not be the public OpenStreetMap Nominatim service (its usage policy)',
    ]);
    expect(
      parseEnv(appEnvSchema, {
        ...validEnv,
        GEOCODER_PROVIDER: 'nominatim',
        GEOCODER_URL: 'http://nominatim.internal:8080',
        GEOCODER_RATE_PER_SECOND: '5',
      }),
    ).toMatchObject({ GEOCODER_PROVIDER: 'nominatim', GEOCODER_RATE_PER_SECOND: 5 });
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

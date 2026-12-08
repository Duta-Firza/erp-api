import { describe, expect, it } from 'vitest';
import {
  appEnvSchema,
  ConfigValidationError,
  DEVELOPMENT_MFA_ENCRYPTION_KEY,
  migrationEnvSchema,
  parseEnv,
  readMonitoringEnv,
} from './env';

const validEnv = {
  DATABASE_URL: 'postgres://erp_app:secret-app@localhost:5432/erp',
  REDIS_URL: 'redis://localhost:6379',
  APP_ORIGIN: 'http://localhost:5173',
};

/** A random 32-byte key in base64, as `openssl rand -base64 32` prints it. */
const MFA_KEY = Buffer.alloc(32, 7).toString('base64');

/** Production needs an SMTP server and a sender, storage, and the 2FA encryption key. */
const productionMail = {
  SMTP_HOST: 'smtp.example.com',
  MAIL_FROM: 'no-reply@example.com',
  S3_ENDPOINT: 'https://storage.example.com',
  S3_ACCESS_KEY_ID: 'GK0123',
  S3_SECRET_ACCESS_KEY: 'storage-secret',
  MFA_ENCRYPTION_KEY: MFA_KEY,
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
  MFA_ENCRYPTION_KEY: DEVELOPMENT_MFA_ENCRYPTION_KEY,
  MFA_ENFORCE_FOR_ADMINS: true,
  API_DOCS_ENABLED: true,
  APP_ENVIRONMENT: 'development',
  SENTRY_SAMPLE_RATE: 1,
  SENTRY_TRACES_SAMPLE_RATE: 0,
  SENTRY_WEB_TRACES_SAMPLE_RATE: 0,
  SLOW_REQUEST_MS: 1000,
  SLOW_QUERY_MS: 500,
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
      'MFA_ENCRYPTION_KEY: is required in production',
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

describe('monitoring settings (OPS-04)', () => {
  it('defaults the environment to NODE_ENV and keeps an explicit one', () => {
    expect(parseEnv(appEnvSchema, validEnv).APP_ENVIRONMENT).toBe('development');
    expect(
      parseEnv(appEnvSchema, { ...validEnv, ...productionMail, NODE_ENV: 'production' })
        .APP_ENVIRONMENT,
    ).toBe('production');
    expect(
      parseEnv(appEnvSchema, {
        ...validEnv,
        ...productionMail,
        NODE_ENV: 'production',
        APP_ENVIRONMENT: 'staging',
      }).APP_ENVIRONMENT,
    ).toBe('staging');
  });

  it('parses the DSNs, the release and the sample rates', () => {
    expect(
      parseEnv(appEnvSchema, {
        ...validEnv,
        APP_RELEASE: '0123456789ab',
        SENTRY_DSN: 'https://public@o1.ingest.de.sentry.io/2',
        SENTRY_WEB_DSN: 'https://web@o1.ingest.de.sentry.io/3',
        SENTRY_SAMPLE_RATE: '0.5',
        SENTRY_WEB_TRACES_SAMPLE_RATE: '0.1',
      }),
    ).toMatchObject({
      APP_RELEASE: '0123456789ab',
      SENTRY_DSN: 'https://public@o1.ingest.de.sentry.io/2',
      SENTRY_WEB_DSN: 'https://web@o1.ingest.de.sentry.io/3',
      SENTRY_SAMPLE_RATE: 0.5,
      SENTRY_TRACES_SAMPLE_RATE: 0,
      SENTRY_WEB_TRACES_SAMPLE_RATE: 0.1,
    });
  });

  it('refuses a DSN without a key, an unknown environment and rates outside 0 to 1', () => {
    expect(
      problemsOf(() =>
        parseEnv(appEnvSchema, {
          ...validEnv,
          SENTRY_DSN: 'https://o1.ingest.de.sentry.io/2',
          APP_ENVIRONMENT: 'qa',
          SENTRY_TRACES_SAMPLE_RATE: '2',
        }),
      ).map((problem) => problem.split(':', 1)[0]),
    ).toEqual(['APP_ENVIRONMENT', 'SENTRY_DSN', 'SENTRY_TRACES_SAMPLE_RATE']);
  });
});

describe('readMonitoringEnv (instrument.ts)', () => {
  it('reads the Sentry settings without the rest of the environment', () => {
    expect(
      readMonitoringEnv({ SENTRY_DSN: 'https://k@o1.ingest.de.sentry.io/2', APP_RELEASE: 'abc' }),
    ).toEqual({
      NODE_ENV: 'development',
      APP_ENVIRONMENT: 'development',
      APP_RELEASE: 'abc',
      SENTRY_DSN: 'https://k@o1.ingest.de.sentry.io/2',
      SENTRY_SAMPLE_RATE: 1,
      SENTRY_TRACES_SAMPLE_RATE: 0,
    });
  });

  it('is null when the settings are invalid, leaving the report to the entrypoint', () => {
    expect(readMonitoringEnv({ SENTRY_DSN: 'not a url' })).toBeNull();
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

describe('two-factor authentication and API docs settings (OPS-05)', () => {
  const production = { ...validEnv, ...productionMail, NODE_ENV: 'production' };

  it('uses the development key and enforcement outside production', () => {
    expect(parseEnv(appEnvSchema, validEnv)).toMatchObject({
      MFA_ENCRYPTION_KEY: DEVELOPMENT_MFA_ENCRYPTION_KEY,
      MFA_ENFORCE_FOR_ADMINS: true,
    });
    expect(Buffer.from(DEVELOPMENT_MFA_ENCRYPTION_KEY, 'base64')).toHaveLength(32);
  });

  it('accepts only 32 bytes of canonical base64 as a key', () => {
    for (const bad of ['short', Buffer.alloc(31).toString('base64'), `${MFA_KEY}x`]) {
      expect(
        problemsOf(() => parseEnv(appEnvSchema, { ...validEnv, MFA_ENCRYPTION_KEY: bad })),
      ).toEqual([
        'MFA_ENCRYPTION_KEY: must be 32 random bytes in base64 (openssl rand -base64 32)',
      ]);
    }
  });

  it('refuses the same key as the previous one', () => {
    expect(
      problemsOf(() =>
        parseEnv(appEnvSchema, {
          ...validEnv,
          MFA_ENCRYPTION_KEY: MFA_KEY,
          MFA_ENCRYPTION_KEY_PREVIOUS: MFA_KEY,
        }),
      ),
    ).toEqual(['MFA_ENCRYPTION_KEY_PREVIOUS: must differ from MFA_ENCRYPTION_KEY']);
  });

  it('refuses MFA_ENFORCE_FOR_ADMINS=false in production only', () => {
    expect(parseEnv(appEnvSchema, { ...validEnv, MFA_ENFORCE_FOR_ADMINS: 'false' })).toMatchObject({
      MFA_ENFORCE_FOR_ADMINS: false,
    });
    expect(
      problemsOf(() => parseEnv(appEnvSchema, { ...production, MFA_ENFORCE_FOR_ADMINS: 'false' })),
    ).toEqual(['MFA_ENFORCE_FOR_ADMINS: must not be false in production: admin roles require 2FA']);
  });

  it('turns the API docs off in production unless API_DOCS_ENABLED=true', () => {
    expect(parseEnv(appEnvSchema, production)).toMatchObject({ API_DOCS_ENABLED: false });
    expect(parseEnv(appEnvSchema, { ...production, API_DOCS_ENABLED: 'true' })).toMatchObject({
      API_DOCS_ENABLED: true,
    });
    expect(parseEnv(appEnvSchema, { ...validEnv, API_DOCS_ENABLED: 'false' })).toMatchObject({
      API_DOCS_ENABLED: false,
    });
  });
});

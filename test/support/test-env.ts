import { type AppEnv, DEVELOPMENT_MFA_ENCRYPTION_KEY } from '../../src/config/env';

/**
 * Environment for tests that do not need real services. The URLs point at a closed port: the pool
 * and the Redis client connect lazily, so nothing tries to connect unless a test asks for it.
 */
export const TEST_ENV: AppEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://erp_app:unused@127.0.0.1:1/erp',
  REDIS_URL: 'redis://127.0.0.1:1',
  APP_ORIGIN: 'http://localhost:5173',
  COOKIE_SECURE: true,
  TRUST_PROXY: false,
  SESSION_IDLE_DAYS: 30,
  SESSION_MAX_DAYS: 90,
  LOGIN_MAX_FAILURES_PER_EMAIL: 5,
  LOGIN_MAX_FAILURES_PER_IP: 20,
  LOGIN_FAILURE_WINDOW_MINUTES: 15,
  LOGIN_LOCKOUT_MINUTES: 15,
  // A closed port: no test sends mail anywhere unless it starts its own SMTP server.
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: 1,
  SMTP_SECURE: false,
  S3_ENDPOINT: 'http://127.0.0.1:1',
  S3_REGION: 'garage',
  S3_BUCKET: 'erp',
  S3_ACCESS_KEY_ID: 'GK000000000000000000000000',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
  S3_FORCE_PATH_STYLE: true,
  MAIL_FROM: 'BILO by Duta Firza Test <no-reply@example.test>',
  // ATT-05: no live geocoding provider in tests.
  GEOCODER_PROVIDER: 'none',
  GEOCODER_RATE_PER_SECOND: 2,
  MFA_ENCRYPTION_KEY: DEVELOPMENT_MFA_ENCRYPTION_KEY,
  // OPS-05: the admins of most tests work without 2FA (like the web's e2e personas); the 2FA tests
  // turn enforcement on.
  MFA_ENFORCE_FOR_ADMINS: false,
  API_DOCS_ENABLED: true,
  // OPS-04: no Sentry in tests unless a test sets a DSN and its own transport.
  APP_ENVIRONMENT: 'test',
  SENTRY_SAMPLE_RATE: 1,
  SENTRY_TRACES_SAMPLE_RATE: 0,
  SENTRY_WEB_TRACES_SAMPLE_RATE: 0,
  SLOW_REQUEST_MS: 1000,
  SLOW_QUERY_MS: 500,
};

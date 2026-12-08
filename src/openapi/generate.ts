import { resolve } from 'node:path';
import type { OpenAPIObject } from '@nestjs/swagger';
import { createApp } from '../bootstrap/create-app';
import { type AppEnv, DEVELOPMENT_MFA_ENCRYPTION_KEY } from '../config/env';
import { buildOpenApiDocument } from './openapi';
import { renderPermissionMatrix } from './permission-matrix';

/** The committed contract file that erp-web generates its client from (ADR 0007). */
export const OPENAPI_FILE = resolve(__dirname, '../../openapi.json');

/**
 * Settings for building the document offline. The database pool and the Redis client connect
 * lazily and nothing here sends a query; the email queue's connection attempt to the closed port is
 * dropped when the app closes.
 */
const OFFLINE_ENV: AppEnv = {
  NODE_ENV: 'test',
  PORT: 3000,
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://erp_app:offline@127.0.0.1:1/erp',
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
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: 1,
  SMTP_SECURE: false,
  S3_ENDPOINT: 'http://127.0.0.1:1',
  S3_REGION: 'garage',
  S3_BUCKET: 'erp',
  S3_ACCESS_KEY_ID: 'GK000000000000000000000000',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
  S3_FORCE_PATH_STYLE: true,
  MAIL_FROM: 'no-reply@example.test',
  GEOCODER_PROVIDER: 'none',
  GEOCODER_RATE_PER_SECOND: 2,
  MFA_ENCRYPTION_KEY: DEVELOPMENT_MFA_ENCRYPTION_KEY,
  MFA_ENFORCE_FOR_ADMINS: true,
  API_DOCS_ENABLED: true,
  APP_ENVIRONMENT: 'test',
  SENTRY_SAMPLE_RATE: 1,
  SENTRY_TRACES_SAMPLE_RATE: 0,
  SENTRY_WEB_TRACES_SAMPLE_RATE: 0,
  SLOW_REQUEST_MS: 1000,
  SLOW_QUERY_MS: 500,
};

/** Builds the API's OpenAPI document without a port, a database or Redis. */
export async function generateOpenApiDocument(): Promise<OpenAPIObject> {
  const app = await createApp(OFFLINE_ENV);
  try {
    return buildOpenApiDocument(app);
  } finally {
    await app.close();
  }
}

/** The permission matrix of the API (OPS-05), without a port, a database or Redis. */
export async function generatePermissionMatrix(): Promise<string> {
  const app = await createApp(OFFLINE_ENV);
  try {
    return renderPermissionMatrix(app, buildOpenApiDocument(app));
  } finally {
    await app.close();
  }
}

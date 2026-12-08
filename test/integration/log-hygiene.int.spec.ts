import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Global, type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Redis } from 'ioredis';
import { Logger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../src/cli/cli.module';
import {
  runSeed,
  SEED_COMPANY_ADMIN,
  SEED_PASSWORD,
  SEED_SUPER_ADMIN,
} from '../../src/cli/commands/seed.command';
import { SEED_CLOCK_EVENTS } from '../../src/cli/commands/seed-attendance';
import { SEED_EMPLOYEES, SEED_STRUCTURE } from '../../src/cli/commands/seed-people';
import type { AppEnv } from '../../src/config/env';
import { LOG_DESTINATION } from '../../src/logging/logging.module';
import { redisOptionsFromUrl } from '../../src/redis/redis-options';
import { WorkerModule } from '../../src/worker.module';
import { APP_ORIGIN, asSession, createApiTestApp, postLogin, signIn } from '../support/api';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { TEST_ENV } from '../support/test-env';
import { redisUrlWithDb } from '../support/worker';

/** Its own Redis database, so the worker here runs this file's jobs and nobody else's. */
const REDIS_DB = 1;

/** Every log line of the API and the worker, as written. */
const lines: string[] = [];
const capture = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    lines.push(chunk.toString('utf8'));
    callback();
  },
});

/** Hands the capturing stream to both processes' loggers instead of stdout. */
@Global()
@Module({
  providers: [{ provide: LOG_DESTINATION, useValue: capture }],
  exports: [LOG_DESTINATION],
})
class LogCaptureModule {}

let database: IsolatedDatabase;
let env: Partial<AppEnv>;
let app: NestFastifyApplication;
let worker: INestApplicationContext;

/**
 * Where Dewi clocks in, near the head office: six decimals, as phones send them. Dewi works a
 * flexible schedule, so the clock-in is open at any time of day.
 */
const CLOCK_IN = { latitude: -6.208731, longitude: 106.845523, accuracyM: 9 };

beforeAll(async () => {
  database = await createIsolatedDatabase();
  const cli = await NestFactory.createApplicationContext(
    CliModule.forRoot({ ...TEST_ENV, DATABASE_URL: database.appUrl }),
    { logger: false },
  );
  try {
    await runSeed(cli, { NODE_ENV: 'development' }, { out: () => undefined });
  } finally {
    await cli.close();
  }
  const redis = new Redis(redisOptionsFromUrl(redisUrlWithDb(REDIS_DB)));
  await redis.flushdb();
  redis.disconnect();

  // Debug level, so more than production would write is checked.
  env = { DATABASE_URL: database.appUrl, REDIS_URL: redisUrlWithDb(REDIS_DB), LOG_LEVEL: 'debug' };
  app = await createApiTestApp({ databaseUrl: database.appUrl, env, imports: [LogCaptureModule] });
  worker = await NestFactory.createApplicationContext(
    {
      module: class LoggedWorkerModule {},
      imports: [WorkerModule.forRoot({ ...TEST_ENV, ...env } as AppEnv), LogCaptureModule],
    },
    { abortOnError: false, bufferLogs: true },
  );
  // As worker.ts does: Nest's Logger writes through pino.
  worker.useLogger(worker.get(Logger));
});

afterAll(async () => {
  await app?.close();
  await worker?.close();
  await database?.drop();
});

/** Every seeded email, full name, phone number and coordinate, in the spellings a log could use. */
function personalData(): string[] {
  const values = new Set<string>([
    SEED_SUPER_ADMIN.email,
    SEED_SUPER_ADMIN.name,
    SEED_COMPANY_ADMIN.email,
    SEED_COMPANY_ADMIN.name,
    String(CLOCK_IN.latitude),
    String(CLOCK_IN.longitude),
  ]);
  for (const employee of SEED_EMPLOYEES) {
    values.add(employee.email);
    values.add(employee.fullName);
    if (employee.phone !== undefined) {
      values.add(employee.phone);
      values.add(employee.phone.replace(/^\+62/, '0'));
    }
  }
  for (const employee of SEED_CLOCK_EVENTS.employees) {
    values.add(String(employee.near.latitude));
    values.add(String(employee.near.longitude));
  }
  for (const structure of Object.values(SEED_STRUCTURE)) {
    for (const location of structure.locations) {
      values.add(String(location.latitude));
      values.add(String(location.longitude));
    }
  }
  return [...values].filter((value) => value.length >= 6);
}

function nextMonday(weeksAhead: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7 || 7) + 7 * weeksAhead);
  return date.toISOString().slice(0, 10);
}

describe('log hygiene (OPS-04)', () => {
  it('writes no seeded email, name, phone number or coordinate while people work', async () => {
    const budiEmail = 'budi.santoso@example.test';
    const sitiEmail = 'siti.rahayu@example.test';

    // A failed sign-in (the email is logged as a hash only), then the real ones.
    expect((await postLogin(app, budiEmail, 'wrong-password')).statusCode).toBe(401);
    const budi = await signIn(app, budiEmail, SEED_PASSWORD);
    const siti = await signIn(app, sitiEmail, SEED_PASSWORD);
    const dewi = await signIn(app, 'dewi.lestari@example.test', SEED_PASSWORD);

    const companies = await asSession(app, budi, { method: 'GET', url: '/api/v1/me/companies' });
    expect(companies.statusCode, companies.body).toBe(200);
    const df = companies
      .json<{ data: { company: { id: string; code: string } }[] }>()
      .data.find((item) => item.company.code === 'DF');
    const companyId = df?.company.id ?? '';
    const headers = { 'x-company-id': companyId };

    // A clock-in with coordinates and a device.
    const clockIn = await asSession(app, dewi, {
      method: 'POST',
      url: '/api/v1/attendance/events',
      payload: { kind: 'in', location: CLOCK_IN, deviceTime: new Date().toISOString() },
      headers: {
        ...headers,
        'idempotency-key': randomUUID(),
        'user-agent':
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      },
    });
    // Between midnight and the early window (06:00 WIB) the clock-in is refused as too early; the
    // request with its coordinates and device went through the logs all the same.
    if (clockIn.statusCode === 422) {
      expect(clockIn.json<{ code: string }>().code, clockIn.body).toBe('CLOCK_IN_TOO_EARLY');
    } else {
      expect(clockIn.statusCode, clockIn.body).toBe(201);
    }

    // A leave request, which Siti (Budi's manager) approves.
    const types = await asSession(app, budi, {
      method: 'GET',
      url: '/api/v1/me/leave/types',
      headers,
    });
    expect(types.statusCode, types.body).toBe(200);
    const annual = types
      .json<{ id: string; code: string }[]>()
      .find((type) => type.code === 'ANNUAL');
    const start = nextMonday(11);
    const request = await asSession(app, budi, {
      method: 'POST',
      url: '/api/v1/leave-requests',
      payload: {
        leaveTypeId: annual?.id,
        startDate: start,
        endDate: start,
        reason: 'Mengantar Andi Pratama ke dokter',
      },
      headers: { ...headers, 'idempotency-key': randomUUID() },
    });
    expect(request.statusCode, request.body).toBe(201);
    const approvalId = request.json<{ approval: { id: string } }>().approval.id;
    const approved = await asSession(app, siti, {
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/approve`,
      payload: { step: 1 },
      headers,
    });
    expect(approved.statusCode, approved.body).toBe(200);

    // A request the API refuses, with personal data in the query string and the body.
    await app.inject({
      method: 'POST',
      url: `/api/v1/auth/login?email=${encodeURIComponent(sitiEmail)}`,
      headers: { origin: APP_ORIGIN },
      payload: { email: sitiEmail },
    });

    // Let the worker deliver the notifications and emails the approval queued (SMTP is closed,
    // so the emails fail and log their failure too).
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    const output = lines.join('');
    expect(output.length).toBeGreaterThan(0);
    // Both wrote, with the OPS-04 fields. In one test process nestjs-pino's root logger is shared,
    // so the worker's lines carry the API's name; its contexts show they are there.
    expect(output).toContain('"name":"erp-api"');
    expect(output).toContain('"context":"WorkerHeartbeatService"');
    expect(output).toContain('"userId"');
    expect(output).toContain('"env":"test"');
    for (const value of personalData()) {
      expect(output, `the logs contain ${value}`).not.toContain(value);
    }
  });
});

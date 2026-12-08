import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../src/common/problem/problem.schema';
import type { AppEnv } from '../../src/config/env';
import { QUEUE_PREFIX } from '../../src/jobs/queue-root.module';
import { SYSTEM_QUEUE } from '../../src/jobs/system/system.queue';
import { JOB_RUNS_KEY } from '../../src/monitoring/job-runs';
import {
  systemStatusSchema,
  workerDownProblemSchema,
  workerHealthSchema,
} from '../../src/monitoring/monitoring.schemas';
import { MONITORED_QUEUES } from '../../src/monitoring/queue-inspector';
import { STATUS_CACHE_KEY, SystemStatusService } from '../../src/monitoring/system-status.service';
import { HEARTBEAT_KEY_PREFIX } from '../../src/monitoring/worker-heartbeats';
import { redisOptionsFromUrl } from '../../src/redis/redis-options';
import { asSession, createApiTestApp, insertUserWithPassword, signIn } from '../support/api';
import { type CompanyFixture, setUpCompany } from '../support/company-fixture';
import { createTestDb, grantGroupRole, type TestDb } from '../support/db';
import { type Garage, startGarage } from '../support/garage';
import { type Mailpit, startMailpit } from '../support/mailpit';
import { redisUrlWithDb, startTestWorker } from '../support/worker';

/** Its own Redis database: the worker probe must not see the heartbeats of other test files. */
const REDIS_DB = 3;

let garage: Garage;
let mailpit: Mailpit;
let env: Partial<AppEnv>;
let app: NestFastifyApplication;
let testDb: TestDb;
let redis: Redis;
let superAdminToken: string;
let company: CompanyFixture;

beforeAll(async () => {
  [garage, mailpit] = await Promise.all([startGarage(), startMailpit()]);
  env = {
    ...garage.env,
    SMTP_HOST: mailpit.host,
    SMTP_PORT: mailpit.smtpPort,
    REDIS_URL: redisUrlWithDb(REDIS_DB),
    APP_RELEASE: '0123456789ab',
    SENTRY_DSN: 'https://public@o1.ingest.de.sentry.io/2',
  };
  app = await createApiTestApp({ env });
  testDb = createTestDb(inject('databaseUrl'));
  redis = new Redis(redisOptionsFromUrl(redisUrlWithDb(REDIS_DB)));
  await redis.flushdb();
});

afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await testDb?.close();
  await Promise.all([garage?.stop(), mailpit?.stop()]);
});

describe('GET /api/health/worker', () => {
  it('answers 503 WORKER_DOWN without a heartbeat', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/health/worker' });
    expect(response.statusCode).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    const problem = workerDownProblemSchema.parse(response.json());
    expect(problem).toMatchObject({ code: 'WORKER_DOWN', lastHeartbeatSeconds: null });
  });

  it('answers 503 when the newest heartbeat is older than 90 seconds', async () => {
    await writeHeartbeat('old-host:1', new Date(Date.now() - 120_000));
    const response = await app.inject({ method: 'GET', url: '/api/health/worker' });
    expect(response.statusCode).toBe(503);
    expect(problemSchema.parse(response.json()).code).toBe('WORKER_DOWN');
    expect(response.json()).toMatchObject({ lastHeartbeatSeconds: expect.any(Number) });
  });

  it('answers 200 with a recent heartbeat', async () => {
    await writeHeartbeat('fresh-host:2', new Date(Date.now() - 5_000));
    const response = await app.inject({ method: 'GET', url: '/api/health/worker' });
    expect(response.statusCode).toBe(200);
    const body = workerHealthSchema.parse(response.json());
    expect(body.lastHeartbeatSeconds).toBeGreaterThanOrEqual(4);
    expect(body.lastHeartbeatSeconds).toBeLessThanOrEqual(90);
    await redis.del(`${HEARTBEAT_KEY_PREFIX}old-host:1`, `${HEARTBEAT_KEY_PREFIX}fresh-host:2`);
  });
});

describe('GET /api/v1/group/system-status', () => {
  let worker: INestApplicationContext;

  beforeAll(async () => {
    const admin = await insertUserWithPassword(testDb.db, { fullName: 'Status Admin' });
    await grantGroupRole(testDb.db, admin.id);
    superAdminToken = await signIn(app, admin.email);
    company = await setUpCompany(app, testDb);
    // The real worker on the same Redis database, with Mailpit as its SMTP server.
    worker = await startTestWorker(REDIS_DB, env);
  });

  afterAll(async () => {
    await worker?.close();
  });

  it('needs a session and platform.system_status.read from a group role', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/group/system-status' });
    expect(anonymous.statusCode).toBe(401);
    for (const member of [company.admin, company.hr, company.outsider]) {
      const response = await asSession(app, member.token, {
        method: 'GET',
        url: '/api/v1/group/system-status',
      });
      expect(response.statusCode).toBe(403);
      expect(problemSchema.parse(response.json()).code).toBe('FORBIDDEN');
    }
  });

  it('reports every dependency, the worker, the queues and the scheduled jobs', async () => {
    await redis.del(STATUS_CACHE_KEY);
    {
      const response = await asSession(app, superAdminToken, {
        method: 'GET',
        url: '/api/v1/group/system-status',
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const status = systemStatusSchema.parse(response.json());

      expect(status.overall).toBe('ok');
      expect(status.environment).toBe('test');
      expect(status.api).toMatchObject({ version: '0.1.0', release: '0123456789ab' });
      expect(status.api.node).toBe(process.version);
      expect(status.dependencies.database).toMatchObject({
        status: 'up',
        serverVersion: expect.stringMatching(/^18/),
        migration: expect.stringMatching(/^\d{4}_/),
      });
      expect(status.dependencies.redis).toMatchObject({
        status: 'up',
        serverVersion: expect.stringMatching(/^8/),
        usedMemoryMb: expect.any(Number),
      });
      expect(status.dependencies.storage.status).toBe('up');
      expect(status.dependencies.smtp).toMatchObject({
        status: 'up',
        checkedAt: expect.any(String),
      });
      expect(status.worker.status).toBe('up');
      expect(status.worker.instances).toHaveLength(1);
      expect(status.worker.instances[0]).toMatchObject({
        version: '0.1.0',
        release: '0123456789ab',
      });
      expect(status.queues.map((item) => item.name)).toEqual([...MONITORED_QUEUES]);
      expect(status.scheduledJobs.map((job) => job.id)).toEqual(
        expect.arrayContaining([
          'iam.sessions.purge',
          'people.employments.close:Asia/Jayapura',
          'attendance.clockout.remind',
          'leave.accrual.tick',
          'files.cleanup',
          'platform.feedback.purge',
        ]),
      );
      const purge = status.scheduledJobs.find((job) => job.id === 'iam.sessions.purge');
      expect(purge).toMatchObject({
        queue: 'iam',
        schedule: { pattern: '0 3 * * *', timezone: 'Asia/Jakarta' },
        nextRunAt: expect.any(String),
        overdue: false,
      });
      expect(status.integrations).toEqual({
        errorTracking: { api: true, worker: true, web: false },
        webPush: false,
        geocoder: 'none',
        mfaEnforced: false,
      });
    }
  });

  it('reports a failed job with a scrubbed reason and degrades the overall state', async () => {
    const queue = new Queue(SYSTEM_QUEUE, {
      connection: redisOptionsFromUrl(redisUrlWithDb(REDIS_DB)),
      prefix: QUEUE_PREFIX,
    });
    try {
      // An unknown job name fails for good (UnrecoverableError) with a message we control below.
      const job = await queue.add('status.probe.fail', {});
      await expect
        .poll(async () => (await queue.getJob(job.id ?? ''))?.finishedOn, {
          timeout: 15_000,
        })
        .toBeDefined();
      await redis.hset(
        `${QUEUE_PREFIX}:${SYSTEM_QUEUE}:${job.id}`,
        'failedReason',
        'Mailbox unavailable for budi.santoso@example.test\n    at SMTPConnection',
      );
      const status = await app.get(SystemStatusService).check();
      const system = status.queues.find((item) => item.name === SYSTEM_QUEUE);
      expect(system?.failed).toBeGreaterThanOrEqual(1);
      expect(system?.recentFailures[0]).toMatchObject({
        job: 'status.probe.fail',
        attempts: 1,
        reason: 'Mailbox unavailable for [email]',
      });
      expect(status.overall).toBe('degraded');
      await queue.clean(0, 100, 'failed');
    } finally {
      await queue.close();
    }
  });

  it('reports storage down and degrades the overall state when Garage stops', async () => {
    await garage.stop();
    const status = await app.get(SystemStatusService).check();
    expect(status.dependencies.storage.status).toBe('down');
    expect(status.dependencies.database.status).toBe('up');
    expect(status.overall).toBe('degraded');
  });

  it('marks a scheduled job overdue from its recorded run', async () => {
    // A daily job, so the worker does not run it during the test and overwrite the record.
    await redis.hset(
      JOB_RUNS_KEY,
      'files.cleanup',
      JSON.stringify({
        startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
        finishedAt: new Date(Date.now() - 3 * 3600_000 + 1_000).toISOString(),
        status: 'ok',
        durationMs: 1_000,
      }),
    );
    // A day later, so the fresh worker has run one full daily interval: 28 hours since the run.
    const status = await app.get(SystemStatusService).check(new Date(Date.now() + 25 * 3600_000));
    const cleanup = status.scheduledJobs.find((job) => job.id === 'files.cleanup');
    expect(cleanup).toMatchObject({ overdue: true, lastRun: { status: 'ok', durationMs: 1_000 } });
  });
});

async function writeHeartbeat(id: string, at: Date): Promise<void> {
  await redis.set(
    `${HEARTBEAT_KEY_PREFIX}${id}`,
    JSON.stringify({
      startedAt: new Date(at.getTime() - 60_000).toISOString(),
      at: at.toISOString(),
      version: '0.1.0',
      release: null,
      queues: ['system'],
      smtp: null,
    }),
    'EX',
    600,
  );
}

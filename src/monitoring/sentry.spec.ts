import { type Job, UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CapturedSentry, captureSentry, flushSentry } from '../../test/support/sentry';
import type { MonitoringEnv } from '../config/env';
import { JobMonitor } from './job-monitor';
import type { JobRuns } from './job-runs';
import {
  monitorConfig,
  reportServerError,
  reportWorkerError,
  sentryOptions,
  WORKER_ERROR_INTERVAL_MS,
} from './sentry';

const env: MonitoringEnv = {
  NODE_ENV: 'production',
  APP_ENVIRONMENT: 'staging',
  SENTRY_SAMPLE_RATE: 1,
  SENTRY_TRACES_SAMPLE_RATE: 0,
};

describe('sentryOptions', () => {
  it('is null without SENTRY_DSN, so the SDK never starts', () => {
    expect(sentryOptions(env)).toBeNull();
  });

  it('defaults the environment and the release, and collects no personal data', () => {
    const options = sentryOptions({
      ...env,
      SENTRY_DSN: 'https://k@o1.ingest.de.sentry.io/2',
      APP_RELEASE: 'abc123',
    });
    expect(options).toMatchObject({
      environment: 'staging',
      release: 'erp-api@abc123',
      sampleRate: 1,
      includeLocalVariables: false,
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpBodies: [],
        urlQueryParams: false,
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
      },
    });
    expect(options).not.toHaveProperty('tracesSampleRate');
  });

  it('takes the overrides and turns tracing on only above 0', () => {
    const options = sentryOptions({
      ...env,
      SENTRY_DSN: 'https://k@o1.ingest.de.sentry.io/2',
      SENTRY_ENVIRONMENT: 'prod-eu',
      SENTRY_RELEASE: 'custom@1',
      SENTRY_TRACES_SAMPLE_RATE: 0.1,
    });
    expect(options).toMatchObject({
      environment: 'prod-eu',
      release: 'custom@1',
      tracesSampleRate: 0.1,
    });
  });
});

describe('monitorConfig', () => {
  it('sets the runtime and the alert threshold by the schedule', () => {
    expect(monitorConfig('0 3 * * *', 'Asia/Jakarta')).toEqual({
      schedule: { type: 'crontab', value: '0 3 * * *' },
      timezone: 'Asia/Jakarta',
      checkinMargin: 5,
      maxRuntime: 30,
      failureIssueThreshold: 1,
      recoveryThreshold: 1,
    });
    expect(monitorConfig('0 * * * *', 'UTC')).toMatchObject({
      maxRuntime: 10,
      failureIssueThreshold: 2,
    });
    expect(monitorConfig('*/15 * * * *', 'UTC')).toMatchObject({
      maxRuntime: 10,
      failureIssueThreshold: 2,
    });
  });
});

describe('with the SDK running (in-memory transport)', () => {
  let sentry: CapturedSentry;
  const runs = { record: vi.fn(async () => undefined) };

  beforeAll(() => {
    sentry = captureSentry();
  });

  afterAll(async () => {
    await sentry.close();
  });

  beforeEach(() => {
    sentry.clear();
  });

  function job(values: Partial<Job>): Job {
    return {
      id: '7',
      name: 'email.send',
      queueName: 'email',
      attemptsMade: 1,
      opts: { attempts: 3 },
      data: { to: 'andi.pratama@example.test' },
      ...values,
    } as unknown as Job;
  }

  it('reports a server error with the route, company and user ID only', async () => {
    reportServerError(new Error('boom'), {
      requestId: 'req-1',
      method: 'GET',
      route: '/api/v1/employees/:id',
      companyId: '0193a5f0-0000-7000-8000-00000000000c',
      userId: '0193a5f0-0000-7000-8000-00000000000a',
    });
    await flushSentry();
    expect(sentry.events()[0]).toMatchObject({
      transaction: 'GET /api/v1/employees/:id',
      tags: {
        requestId: 'req-1',
        route: 'GET /api/v1/employees/:id',
        companyId: '0193a5f0-0000-7000-8000-00000000000c',
      },
      user: { id: '0193a5f0-0000-7000-8000-00000000000a' },
    });
  });

  it('sends nothing for an attempt that will be retried', async () => {
    new JobMonitor(runs as unknown as JobRuns).failed(job({}), new Error('SMTP timeout'));
    await flushSentry();
    expect(sentry.events()).toEqual([]);
  });

  it('reports a job that fails for good with its tags and fingerprint, without its data', async () => {
    new JobMonitor(runs as unknown as JobRuns).failed(
      job({ attemptsMade: 3 }),
      new Error('Mailbox full for andi.pratama@example.test'),
    );
    await flushSentry();
    const [event] = sentry.events();
    expect(event).toMatchObject({
      tags: { queue: 'email', job: 'email.send', attempts: '3' },
      fingerprint: ['email', 'email.send', 'Error'],
      release: 'erp-api@0123456789ab',
      environment: 'test',
    });
    expect(sentry.bodies.join('\n')).not.toContain('andi.pratama@example.test');
  });

  it('reports an UnrecoverableError on its first attempt', async () => {
    new JobMonitor(runs as unknown as JobRuns).failed(
      job({ attemptsMade: 1 }),
      new UnrecoverableError('Unknown template'),
    );
    await flushSentry();
    expect(sentry.events()).toHaveLength(1);
  });

  it('reports worker errors at most once per 5 minutes per queue', async () => {
    const now = Date.now();
    expect(reportWorkerError('leave', new Error('Connection is closed'), now)).toBe(true);
    expect(reportWorkerError('leave', new Error('Connection is closed'), now + 1_000)).toBe(false);
    expect(reportWorkerError('iam', new Error('Connection is closed'), now + 1_000)).toBe(true);
    expect(
      reportWorkerError('leave', new Error('Connection is closed'), now + WORKER_ERROR_INTERVAL_MS),
    ).toBe(true);
    await flushSentry();
    expect(sentry.events()).toHaveLength(3);
  });
});

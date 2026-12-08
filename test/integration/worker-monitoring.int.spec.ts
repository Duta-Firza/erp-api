import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_QUEUE, SystemJob } from '../../src/jobs/system/system.queue';
import { type JobRun, JobRuns } from '../../src/monitoring/job-runs';
import { MONITORED_QUEUES } from '../../src/monitoring/queue-inspector';
import { setMonitoringService } from '../../src/monitoring/sentry';
import { WorkerHeartbeatService } from '../../src/monitoring/worker-heartbeat.service';
import { HEARTBEAT_KEY_PREFIX, heartbeatSchema } from '../../src/monitoring/worker-heartbeats';
import { redisOptionsFromUrl } from '../../src/redis/redis-options';
import { type CapturedSentry, captureSentry, flushSentry } from '../support/sentry';
import { redisUrlWithDb, startTestWorker } from '../support/worker';

/**
 * Its own Redis database, so the heartbeat, the run records and the schedulers are this file's
 * alone. Sentry runs with an in-memory transport for the whole file.
 */
const REDIS_DB = 15;

let worker: INestApplicationContext;
let redis: Redis;
let queue: Queue;
let sentry: CapturedSentry;

beforeAll(async () => {
  redis = new Redis(redisOptionsFromUrl(redisUrlWithDb(REDIS_DB)));
  await redis.flushdb();
  sentry = captureSentry();
  setMonitoringService('worker');
  worker = await startTestWorker(REDIS_DB, { APP_RELEASE: 'abcdef123456' });
  queue = worker.get<Queue>(getQueueToken(SYSTEM_QUEUE));
});

afterAll(async () => {
  await worker?.close();
  redis?.disconnect();
  await sentry?.close();
});

async function runOf(schedulerId: string): Promise<JobRun | undefined> {
  return (await worker.get(JobRuns).all()).get(schedulerId);
}

describe('worker heartbeat (OPS-04)', () => {
  it('writes its heartbeat with a 10-minute TTL when it starts', async () => {
    const instanceId = worker.get(WorkerHeartbeatService).instanceId;
    const key = `${HEARTBEAT_KEY_PREFIX}${instanceId}`;
    const raw = await redis.get(key);
    expect(raw).not.toBeNull();
    const heartbeat = heartbeatSchema.parse(JSON.parse(raw ?? '{}'));
    expect(heartbeat).toMatchObject({ version: '0.1.0', release: 'abcdef123456' });
    expect(heartbeat.queues).toEqual([...MONITORED_QUEUES].sort());
    // The test SMTP port is closed: the worker reports SMTP down, it does not crash.
    expect(heartbeat.smtp).toMatchObject({ status: 'down', checkedAt: expect.any(String) });
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(500);
    expect(ttl).toBeLessThanOrEqual(600);
  });

  it('writes a new heartbeat on every beat', async () => {
    const service = worker.get(WorkerHeartbeatService);
    const later = new Date(Date.now() + 30_000);
    await service.beat(later);
    const raw = await redis.get(`${HEARTBEAT_KEY_PREFIX}${service.instanceId}`);
    expect(heartbeatSchema.parse(JSON.parse(raw ?? '{}')).at).toBe(later.toISOString());
  });
});

describe('scheduled job runs (OPS-04)', () => {
  it('records a run that succeeds', async () => {
    await queue.upsertJobScheduler('test.monitor.ok', { every: 1_000 }, { name: SystemJob.Ping });
    try {
      await expect
        .poll(async () => (await runOf('test.monitor.ok'))?.status, { timeout: 15_000 })
        .toBe('ok');
      const run = await runOf('test.monitor.ok');
      expect(run).toMatchObject({ finishedAt: expect.any(String), durationMs: expect.any(Number) });
      expect(Date.parse(run?.finishedAt ?? '')).toBeGreaterThanOrEqual(
        Date.parse(run?.startedAt ?? ''),
      );
    } finally {
      await queue.removeJobScheduler('test.monitor.ok');
    }
  });

  it('records a run that fails for good', async () => {
    // No processor handles this name: an UnrecoverableError, so the first attempt is the last.
    await queue.upsertJobScheduler('test.monitor.fail', { every: 1_000 }, { name: 'nobody' });
    try {
      await expect
        .poll(async () => (await runOf('test.monitor.fail'))?.status, { timeout: 15_000 })
        .toBe('failed');
    } finally {
      await queue.removeJobScheduler('test.monitor.fail');
    }
  });

  it('records nothing for jobs that no scheduler created', async () => {
    const job = await queue.add(SystemJob.Ping, {});
    await expect
      .poll(async () => (await queue.getJob(job.id ?? ''))?.finishedOn, { timeout: 15_000 })
      .toBeDefined();
    const runs = await worker.get(JobRuns).all();
    expect([...runs.keys()].every((id) => id.startsWith('test.monitor.'))).toBe(true);
  });
});

async function checkInsOf(slug: string, statuses: readonly string[]) {
  await expect
    .poll(
      async () => {
        await flushSentry();
        const seen = sentry.checkIns().filter((item) => item.monitor_slug === slug);
        return statuses.every((status) => seen.some((item) => item.status === status));
      },
      { timeout: 20_000, interval: 250 },
    )
    .toBe(true);
  return sentry.checkIns().filter((item) => item.monitor_slug === slug);
}

describe('Sentry in the worker (OPS-04)', () => {
  it('sends in_progress then ok check-ins for a scheduled run, with its monitor', async () => {
    await queue.upsertJobScheduler(
      'test.sentry.ok',
      { pattern: '* * * * * *' },
      { name: SystemJob.Ping, data: {} },
    );
    try {
      const checkIns = await checkInsOf('test-sentry-ok', ['in_progress', 'ok']);
      const started = checkIns.find((item) => item.status === 'in_progress');
      const finished = checkIns.find(
        (item) => item.status === 'ok' && item.check_in_id === started?.check_in_id,
      );
      expect(started).toMatchObject({
        release: 'erp-api@0123456789ab',
        environment: 'test',
        monitor_config: {
          schedule: { type: 'crontab', value: '* * * * * *' },
          timezone: 'UTC',
          checkin_margin: 5,
        },
      });
      expect(finished).toMatchObject({ duration: expect.any(Number) });
    } finally {
      await queue.removeJobScheduler('test.sentry.ok');
    }
  });

  it('sends an error check-in and one scrubbed event for a run that fails for good', async () => {
    await queue.upsertJobScheduler(
      'test.sentry.fail',
      { pattern: '* * * * * *' },
      { name: 'test.unknown', data: { email: 'andi.pratama@example.test' } },
    );
    try {
      await checkInsOf('test-sentry-fail', ['in_progress', 'error']);
      await flushSentry();
      const event = sentry
        .events()
        .find((item) => (item.tags as Record<string, string> | undefined)?.job === 'test.unknown');
      expect(event).toMatchObject({
        tags: { service: 'worker', queue: 'system', job: 'test.unknown', attempts: '1' },
        fingerprint: ['system', 'test.unknown', 'UnrecoverableError'],
      });
      expect(sentry.bodies.join('\n')).not.toContain('andi.pratama@example.test');
    } finally {
      await queue.removeJobScheduler('test.sentry.fail');
    }
  });

  it('sends nothing for jobs that succeed outside a scheduler', async () => {
    sentry.clear();
    const job = await queue.add(SystemJob.Ping, {});
    await expect
      .poll(async () => (await queue.getJob(job.id ?? ''))?.finishedOn, { timeout: 15_000 })
      .toBeDefined();
    await flushSentry();
    expect(sentry.events()).toEqual([]);
    expect(sentry.checkIns().filter((item) => item.monitor_slug === 'ping')).toEqual([]);
  });
});

describe('worker shutdown (OPS-04)', () => {
  it('removes its heartbeat when it stops', async () => {
    const instanceId = worker.get(WorkerHeartbeatService).instanceId;
    await worker.close();
    expect(await redis.exists(`${HEARTBEAT_KEY_PREFIX}${instanceId}`)).toBe(0);
  });
});

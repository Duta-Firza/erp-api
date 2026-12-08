import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_QUEUE, SystemJob } from '../../src/jobs/system/system.queue';
import { type JobRun, JobRuns } from '../../src/monitoring/job-runs';
import { MONITORED_QUEUES } from '../../src/monitoring/queue-inspector';
import { WorkerHeartbeatService } from '../../src/monitoring/worker-heartbeat.service';
import { HEARTBEAT_KEY_PREFIX, heartbeatSchema } from '../../src/monitoring/worker-heartbeats';
import { redisOptionsFromUrl } from '../../src/redis/redis-options';
import { redisUrlWithDb, startTestWorker } from '../support/worker';

/** Its own Redis database, so the heartbeat and the run records are this file's alone. */
const REDIS_DB = 15;

let worker: INestApplicationContext;
let redis: Redis;
let queue: Queue;

beforeAll(async () => {
  redis = new Redis(redisOptionsFromUrl(redisUrlWithDb(REDIS_DB)));
  await redis.flushdb();
  worker = await startTestWorker(REDIS_DB, { APP_RELEASE: 'abcdef123456' });
  queue = worker.get<Queue>(getQueueToken(SYSTEM_QUEUE));
});

afterAll(async () => {
  await worker?.close();
  redis?.disconnect();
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

describe('worker shutdown (OPS-04)', () => {
  it('removes its heartbeat when it stops', async () => {
    const instanceId = worker.get(WorkerHeartbeatService).instanceId;
    await worker.close();
    expect(await redis.exists(`${HEARTBEAT_KEY_PREFIX}${instanceId}`)).toBe(0);
  });
});

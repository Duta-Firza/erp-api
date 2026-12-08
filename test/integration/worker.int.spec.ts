import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type Queue, QueueEvents } from 'bullmq';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  ANONYMIZE_SCHEDULE,
  ATTENDANCE_QUEUE,
  AttendanceJob,
  CLOCK_OUT_REMIND_SCHEDULE,
  GEOCODE_SWEEP_SCHEDULE,
} from '../../src/attendance/jobs/attendance.queue';
import {
  ATTENDANCE_DAYS_QUEUE,
  AttendanceDaysJob,
  DAY_TICK_SCHEDULE,
} from '../../src/attendance/jobs/attendance-jobs';
import {
  EXPIRE_INVITATIONS_SCHEDULE,
  IAM_QUEUE,
  IamJob,
  PURGE_SESSIONS_SCHEDULE,
  PURGE_TOKENS_SCHEDULE,
} from '../../src/iam/jobs/iam.queue';
import { QUEUE_PREFIX } from '../../src/jobs/queue-root.module';
import {
  FEEDBACK_PURGE_SCHEDULE,
  SYSTEM_QUEUE,
  SystemJob,
} from '../../src/jobs/system/system.queue';
import {
  CLOSE_EMPLOYMENTS_TIMEZONES,
  closeEmploymentsSchedule,
  PEOPLE_QUEUE,
  PeopleJob,
} from '../../src/people/jobs/people.queue';
import {
  CLEANUP_FILES_SCHEDULE,
  STORAGE_QUEUE,
  StorageJob,
} from '../../src/platform/storage/jobs/storage.queue';
import { redisOptionsFromUrl } from '../../src/redis/redis-options';
import { WorkerModule } from '../../src/worker.module';
import { TEST_ENV } from '../support/test-env';

describe('worker', () => {
  let worker: INestApplicationContext;
  let events: QueueEvents;
  let queue: Queue;

  beforeAll(async () => {
    const redisUrl = inject('redisUrl');
    worker = await NestFactory.createApplicationContext(
      WorkerModule.forRoot({ ...TEST_ENV, REDIS_URL: redisUrl }),
      { logger: false, abortOnError: false },
    );
    queue = worker.get<Queue>(getQueueToken(SYSTEM_QUEUE));
    events = new QueueEvents(SYSTEM_QUEUE, {
      connection: redisOptionsFromUrl(redisUrl),
      prefix: QUEUE_PREFIX,
    });
    await events.waitUntilReady();
  });

  afterAll(async () => {
    await events?.close();
    // Closing the context closes the BullMQ workers and queues (graceful shutdown path).
    await worker?.close();
  });

  it('processes a ping job on the system queue', async () => {
    const job = await queue.add(SystemJob.Ping, {});
    const result = await job.waitUntilFinished(events, 15_000);
    expect(result).toEqual({ pong: true, processedAt: expect.any(String) });
  });

  it('schedules the daily feedback purge (OPS-06)', async () => {
    const scheduler = await queue.getJobScheduler(SystemJob.FeedbackPurge);
    expect(scheduler).toMatchObject({
      name: SystemJob.FeedbackPurge,
      pattern: FEEDBACK_PURGE_SCHEDULE.pattern,
      tz: FEEDBACK_PURGE_SCHEDULE.tz,
    });
  });

  it('schedules the daily session purge', async () => {
    const iamQueue = worker.get<Queue>(getQueueToken(IAM_QUEUE));
    const scheduler = await iamQueue.getJobScheduler(IamJob.PurgeSessions);
    expect(scheduler).toMatchObject({
      name: IamJob.PurgeSessions,
      pattern: PURGE_SESSIONS_SCHEDULE.pattern,
      tz: PURGE_SESSIONS_SCHEDULE.tz,
    });
  });

  it('schedules the daily account token purge', async () => {
    const iamQueue = worker.get<Queue>(getQueueToken(IAM_QUEUE));
    expect(await iamQueue.getJobScheduler(IamJob.PurgeTokens)).toMatchObject({
      name: IamJob.PurgeTokens,
      pattern: PURGE_TOKENS_SCHEDULE.pattern,
      tz: PURGE_TOKENS_SCHEDULE.tz,
    });
  });

  it('schedules the daily invitation expiry', async () => {
    const iamQueue = worker.get<Queue>(getQueueToken(IAM_QUEUE));
    expect(await iamQueue.getJobScheduler(IamJob.ExpireInvitations)).toMatchObject({
      name: IamJob.ExpireInvitations,
      pattern: EXPIRE_INVITATIONS_SCHEDULE.pattern,
      tz: EXPIRE_INVITATIONS_SCHEDULE.tz,
    });
  });

  it('schedules the daily file cleanup', async () => {
    const storageQueue = worker.get<Queue>(getQueueToken(STORAGE_QUEUE));
    expect(await storageQueue.getJobScheduler(StorageJob.CleanupFiles)).toMatchObject({
      name: StorageJob.CleanupFiles,
      pattern: CLEANUP_FILES_SCHEDULE.pattern,
      tz: CLEANUP_FILES_SCHEDULE.tz,
    });
  });

  it('schedules the daily employment closing at midnight in each company timezone', async () => {
    const peopleQueue = worker.get<Queue>(getQueueToken(PEOPLE_QUEUE));
    for (const timeZone of CLOSE_EMPLOYMENTS_TIMEZONES) {
      const schedule = closeEmploymentsSchedule(timeZone);
      expect(await peopleQueue.getJobScheduler(schedule.id)).toMatchObject({
        name: PeopleJob.CloseEmployments,
        pattern: '0 0 * * *',
        tz: timeZone,
      });
    }
  });

  it('schedules the hourly location anonymization', async () => {
    const attendanceQueue = worker.get<Queue>(getQueueToken(ATTENDANCE_QUEUE));
    expect(await attendanceQueue.getJobScheduler(ANONYMIZE_SCHEDULE.id)).toMatchObject({
      name: AttendanceJob.AnonymizeLocations,
      pattern: '0 * * * *',
      tz: 'UTC',
    });
  });

  it('schedules the hourly geocoding sweep', async () => {
    const attendanceQueue = worker.get<Queue>(getQueueToken(ATTENDANCE_QUEUE));
    expect(await attendanceQueue.getJobScheduler(GEOCODE_SWEEP_SCHEDULE.id)).toMatchObject({
      name: AttendanceJob.GeocodeSweep,
      pattern: '0 * * * *',
    });
  });

  it('schedules the clock-out reminder every 15 minutes', async () => {
    const attendanceQueue = worker.get<Queue>(getQueueToken(ATTENDANCE_QUEUE));
    expect(await attendanceQueue.getJobScheduler(CLOCK_OUT_REMIND_SCHEDULE.id)).toMatchObject({
      name: AttendanceJob.ClockOutRemind,
      pattern: '*/15 * * * *',
      tz: 'UTC',
    });
  });

  it('schedules the hourly attendance day tick', async () => {
    const daysQueue = worker.get<Queue>(getQueueToken(ATTENDANCE_DAYS_QUEUE));
    expect(await daysQueue.getJobScheduler(DAY_TICK_SCHEDULE.id)).toMatchObject({
      name: AttendanceDaysJob.Tick,
      pattern: '0 * * * *',
      tz: 'UTC',
    });
  });

  it('fails an unknown job without retrying it', async () => {
    const job = await queue.add('does-not-exist', {}, { attempts: 3 });
    await expect(job.waitUntilFinished(events, 15_000)).rejects.toThrow(/Unknown job/);
    const stored = await queue.getJob(job.id ?? '');
    expect(stored?.attemptsMade).toBe(1);
  });
});

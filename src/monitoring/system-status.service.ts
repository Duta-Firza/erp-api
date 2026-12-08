import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { PG_POOL } from '../db/database.module';
import { MIGRATIONS_FOLDER } from '../db/migrator';
import { withTimeout } from '../jobs/with-timeout';
import { ObjectStorage } from '../platform/storage/object-storage';
import { REDIS } from '../redis/redis.module';
import { JobRuns, parseJson } from './job-runs';
import {
  type SystemQueueStatus,
  type SystemStatus,
  systemStatusSchema,
} from './monitoring.schemas';
import { MONITORED_QUEUES, QueueInspector, type SchedulerSnapshot } from './queue-inspector';
import {
  type CheckStatus,
  isOverdue,
  overallStatus,
  scheduleIntervalMs,
  workerState,
} from './status-rules';
import { API_VERSION, PROCESS_STARTED_AT } from './version';
import { WorkerHeartbeats, type WorkerInstance } from './worker-heartbeats';

/** Each check gives up after this long, so the page never hangs on a dead dependency. */
export const STATUS_CHECK_TIMEOUT_MS = 2_000;
/** The last response is cached this long (`erp:status:cache`). */
export const STATUS_CACHE_TTL_SECONDS = 10;
export const STATUS_CACHE_KEY = 'erp:status:cache';

interface Timed<T> {
  readonly status: 'up' | 'down';
  readonly latencyMs: number;
  readonly value: T | null;
}

/**
 * "Status sistem" (OPS-04): the database, Redis, storage and SMTP (from the worker's heartbeat),
 * the worker instances, every queue and scheduled job, the versions and the integrations. A failing
 * dependency is data, not an error: the response is always `200`. Read-only, and it shows no
 * personal data (failure reasons are cut and scrubbed).
 */
@Injectable()
export class SystemStatusService {
  private readonly logger = new Logger(SystemStatusService.name);
  private migrationTags: Map<number, string> | undefined;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly storage: ObjectStorage,
    private readonly heartbeats: WorkerHeartbeats,
    private readonly runs: JobRuns,
    private readonly inspector: QueueInspector,
  ) {}

  /** The cached status when it is at most 10 seconds old, else a fresh one. */
  async get(): Promise<SystemStatus> {
    const cached = await this.timed(() => this.redis.get(STATUS_CACHE_KEY));
    if (cached.value !== null) {
      const parsed = systemStatusSchema.safeParse(parseJson(cached.value));
      if (parsed.success) {
        return parsed.data;
      }
    }
    const status = await this.check();
    if (cached.status === 'up') {
      await this.timed(() =>
        this.redis.set(STATUS_CACHE_KEY, JSON.stringify(status), 'EX', STATUS_CACHE_TTL_SECONDS),
      );
    }
    return status;
  }

  /** Runs every check now. */
  async check(now: Date = new Date()): Promise<SystemStatus> {
    const [database, redis, storage, instances, runs] = await Promise.all([
      this.checkDatabase(),
      this.checkRedis(),
      this.checkStorage(),
      this.timed(() => this.heartbeats.list()),
      this.timed(() => this.runs.all()),
    ]);
    const redisUp = redis.status === 'up';
    const [queues, schedulers] = redisUp
      ? await Promise.all([this.queueSnapshots(now), this.schedulerSnapshots()])
      : [[], []];

    const workers: readonly WorkerInstance[] = instances.value ?? [];
    const newest = workers[0];
    const worker = workerState(newest === undefined ? null : new Date(newest.heartbeat.at), now);
    const oldestStart = workers.reduce<Date | null>((oldest, instance) => {
      const startedAt = new Date(instance.heartbeat.startedAt);
      return oldest === null || startedAt < oldest ? startedAt : oldest;
    }, null);
    const smtp =
      workers.find((instance) => instance.heartbeat.smtp !== null)?.heartbeat.smtp ?? undefined;

    const lastRuns = runs.value ?? new Map();
    const scheduledJobs = schedulers.map((scheduler) => {
      const lastRun = lastRuns.get(scheduler.id) ?? null;
      return {
        id: scheduler.id,
        queue: scheduler.queue,
        job: scheduler.job,
        schedule: {
          pattern:
            scheduler.pattern ?? (scheduler.every === null ? '' : `every ${scheduler.every} ms`),
          timezone: scheduler.timezone,
        },
        nextRunAt: scheduler.nextRunAt,
        lastRun,
        overdue: isOverdue({
          intervalMs: scheduleIntervalMs(scheduler.pattern, scheduler.every ?? undefined),
          lastStartedAt: lastRun === null ? null : new Date(lastRun.startedAt),
          workerStartedAt: oldestStart,
          now,
        }),
      };
    });

    const smtpStatus: CheckStatus = smtp === undefined ? 'down' : smtp.status;
    const storageStatus: CheckStatus = this.storage.configured ? storage.status : 'not_configured';
    return {
      checkedAt: now.toISOString(),
      overall: overallStatus({
        database: database.status,
        redis: redis.status,
        storage: storageStatus,
        smtp: smtpStatus,
        worker,
        anyJobOverdue: scheduledJobs.some((job) => job.overdue),
        queues,
        now,
      }),
      environment: this.env.APP_ENVIRONMENT,
      api: {
        version: API_VERSION,
        release: this.env.APP_RELEASE ?? null,
        startedAt: PROCESS_STARTED_AT.toISOString(),
        node: process.version,
      },
      worker: {
        status: worker,
        instances: workers.map((instance) => ({
          id: instance.id,
          version: instance.heartbeat.version,
          release: instance.heartbeat.release,
          startedAt: instance.heartbeat.startedAt,
          lastHeartbeatAt: instance.heartbeat.at,
        })),
      },
      dependencies: {
        database: {
          status: database.status,
          latencyMs: database.latencyMs,
          serverVersion: database.value?.serverVersion ?? null,
          migration: database.value?.migration ?? null,
        },
        redis: {
          status: redis.status,
          latencyMs: redis.latencyMs,
          serverVersion: redis.value?.serverVersion ?? null,
          usedMemoryMb: redis.value?.usedMemoryMb ?? null,
        },
        storage: {
          status: storageStatus,
          latencyMs: storageStatus === 'not_configured' ? null : storage.latencyMs,
        },
        smtp: {
          status: smtpStatus,
          latencyMs: smtp?.latencyMs ?? null,
          checkedAt: smtp?.checkedAt ?? null,
        },
      },
      queues,
      scheduledJobs,
      integrations: {
        errorTracking: {
          api: this.env.SENTRY_DSN !== undefined,
          worker: this.env.SENTRY_DSN !== undefined,
          web: this.env.SENTRY_WEB_DSN !== undefined,
        },
        webPush: this.env.WEB_PUSH_VAPID_PUBLIC_KEY !== undefined,
        geocoder: this.env.GEOCODER_PROVIDER,
        mfaEnforced: this.env.MFA_ENFORCE_FOR_ADMINS,
      },
    };
  }

  private checkDatabase(): Promise<Timed<{ serverVersion: string; migration: string | null }>> {
    return this.timed(async () => {
      const version = await this.pool.query<{ server_version: string }>(
        "select current_setting('server_version') as server_version",
      );
      return {
        serverVersion: version.rows[0]?.server_version ?? 'unknown',
        migration: await this.latestMigration(),
      };
    });
  }

  /** The latest applied migration, or null when the history cannot be read (no grant yet). */
  private async latestMigration(): Promise<string | null> {
    try {
      const latest = await this.pool.query<{ created_at: string }>(
        'select created_at::text as created_at from drizzle.__drizzle_migrations order by id desc limit 1',
      );
      const createdAt = latest.rows[0]?.created_at;
      return createdAt === undefined ? null : this.migrationTag(Number(createdAt));
    } catch {
      return null;
    }
  }

  private checkRedis(): Promise<
    Timed<{ serverVersion: string | null; usedMemoryMb: number | null }>
  > {
    return this.timed(async () => {
      const pong = await this.redis.ping();
      if (pong !== 'PONG') {
        throw new Error('Unexpected reply to PING');
      }
      const info = parseInfo(await this.redis.info());
      const usedMemory = Number(info.get('used_memory'));
      return {
        serverVersion: info.get('redis_version') ?? null,
        usedMemoryMb: Number.isFinite(usedMemory)
          ? Math.round((usedMemory / (1024 * 1024)) * 10) / 10
          : null,
      };
    });
  }

  private checkStorage(): Promise<Timed<null>> {
    if (!this.storage.configured) {
      return Promise.resolve({ status: 'down', latencyMs: 0, value: null });
    }
    return this.timed(async () => {
      await this.storage.checkBucket();
      return null;
    });
  }

  private async queueSnapshots(now: Date): Promise<SystemQueueStatus[]> {
    const results = await Promise.all(
      MONITORED_QUEUES.map((name) => this.timed(() => this.inspector.snapshot(name, now))),
    );
    return results.flatMap((result) =>
      result.value === null
        ? []
        : [{ ...result.value, recentFailures: [...result.value.recentFailures] }],
    );
  }

  private async schedulerSnapshots(): Promise<SchedulerSnapshot[]> {
    const results = await Promise.all(
      MONITORED_QUEUES.map((name) => this.timed(() => this.inspector.schedulers(name))),
    );
    return results
      .flatMap((result) => result.value ?? [])
      .sort((a, b) => a.queue.localeCompare(b.queue) || a.id.localeCompare(b.id));
  }

  /** Runs one check with the 2-second timeout and measures it. */
  private async timed<T>(check: () => Promise<T>): Promise<Timed<T>> {
    const started = performance.now();
    const latency = () => Math.round(performance.now() - started);
    try {
      const value = await withTimeout(
        check(),
        STATUS_CHECK_TIMEOUT_MS,
        () => new Error(`Timed out after ${STATUS_CHECK_TIMEOUT_MS} ms`),
      );
      return { status: 'up', latencyMs: latency(), value };
    } catch (error) {
      this.logger.warn(
        `A status check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { status: 'down', latencyMs: latency(), value: null };
    }
  }

  /** The tag of a migration (`0058_monitoring`) from its journal timestamp. */
  private migrationTag(createdAt: number): string {
    this.migrationTags ??= readMigrationTags();
    return this.migrationTags.get(createdAt) ?? String(createdAt);
  }
}

/** `when` → `tag` from drizzle-kit's journal, or nothing when the folder is not shipped. */
function readMigrationTags(): Map<number, string> {
  const tags = new Map<number, string>();
  try {
    const journal: unknown = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    );
    if (typeof journal === 'object' && journal !== null && 'entries' in journal) {
      const entries: unknown = journal.entries;
      if (Array.isArray(entries)) {
        for (const entry of entries as unknown[]) {
          if (
            typeof entry === 'object' &&
            entry !== null &&
            'when' in entry &&
            'tag' in entry &&
            typeof entry.when === 'number' &&
            typeof entry.tag === 'string'
          ) {
            tags.set(entry.when, entry.tag);
          }
        }
      }
    }
  } catch {
    // Without the journal, the migration shows as its timestamp.
  }
  return tags;
}

/** The `key:value` lines of Redis `INFO`. */
function parseInfo(info: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of info.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator > 0 && !line.startsWith('#')) {
      values.set(line.slice(0, separator), line.slice(separator + 1).trim());
    }
  }
  return values;
}

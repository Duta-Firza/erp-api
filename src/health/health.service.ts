import { Injectable, Logger } from '@nestjs/common';
import { WorkerHeartbeats } from '../monitoring/worker-heartbeats';
import { DatabaseHealthIndicator, RedisHealthIndicator } from './health.indicators';
import type { DependencyCheck, ReadinessChecks } from './health.schemas';

/** A readiness check slower than this counts as down, so probes never hang. */
export const READINESS_CHECK_TIMEOUT_MS = 2_000;
/** The worker probe passes when the newest heartbeat is at most this old (OPS-04). */
export const WORKER_HEARTBEAT_MAX_AGE_SECONDS = 90;

export interface Readiness {
  readonly ready: boolean;
  readonly checks: ReadinessChecks;
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly database: DatabaseHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly heartbeats: WorkerHeartbeats,
  ) {}

  /** Age of the newest worker heartbeat in seconds, or null without one (or without Redis). */
  async lastWorkerHeartbeatSeconds(now: Date = new Date()): Promise<number | null> {
    try {
      const [newest] = await withTimeout(this.heartbeats.list(), READINESS_CHECK_TIMEOUT_MS);
      return newest === undefined
        ? null
        : Math.max(0, Math.floor((now.getTime() - Date.parse(newest.heartbeat.at)) / 1000));
    } catch (error) {
      this.logger.warn(
        `Worker probe could not read the heartbeats: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async readiness(): Promise<Readiness> {
    const [database, redis] = await Promise.all([
      this.run('database', () => this.database.check()),
      this.run('redis', () => this.redis.check()),
    ]);
    return {
      ready: database.status === 'up' && redis.status === 'up',
      checks: { database, redis },
    };
  }

  private async run(name: string, check: () => Promise<void>): Promise<DependencyCheck> {
    const startedAt = performance.now();
    const latency = () => Math.round(performance.now() - startedAt);
    try {
      await withTimeout(check(), READINESS_CHECK_TIMEOUT_MS);
      return { status: 'up', latencyMs: latency() };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Readiness check "${name}" failed: ${reason}`);
      return { status: 'down', latencyMs: latency() };
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

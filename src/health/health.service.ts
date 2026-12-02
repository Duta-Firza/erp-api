import { Injectable, Logger } from '@nestjs/common';
import { DatabaseHealthIndicator, RedisHealthIndicator } from './health.indicators';
import type { DependencyCheck, ReadinessChecks } from './health.schemas';

/** A readiness check slower than this counts as down, so probes never hang. */
export const READINESS_CHECK_TIMEOUT_MS = 2_000;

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
  ) {}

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

import { hostname } from 'node:os';
import { WorkerHost } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { withTimeout } from '../jobs/with-timeout';
import { MailTransport } from '../platform/email/mail-transport';
import { API_VERSION, PROCESS_STARTED_AT } from './version';
import { type Heartbeat, type SmtpCheck, WorkerHeartbeats } from './worker-heartbeats';

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const SMTP_CHECK_INTERVAL_MS = 5 * 60_000;
export const SMTP_CHECK_TIMEOUT_MS = 10_000;

/**
 * The worker's heartbeat (OPS-04): every 30 seconds it writes `erp:worker:heartbeat:<host>:<pid>`
 * (TTL 10 minutes) with its start time, version, release, the queues it consumes and its own SMTP
 * check, which runs every 5 minutes with a 10-second timeout. An interval timer, not a BullMQ job,
 * so it keeps beating while the queues are busy.
 */
@Injectable()
export class WorkerHeartbeatService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkerHeartbeatService.name);
  readonly instanceId = `${hostname()}:${process.pid}`;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private smtpTimer: NodeJS.Timeout | undefined;
  private smtp: SmtpCheck | null = null;
  private stopped = false;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv,
    private readonly heartbeats: WorkerHeartbeats,
    private readonly mail: MailTransport,
    private readonly discovery: DiscoveryService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // The first heartbeat carries an SMTP result, so a fresh worker never shows SMTP as unknown.
    await this.checkSmtp();
    await this.beat();
    this.heartbeatTimer = setInterval(() => void this.beat(), HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
    this.smtpTimer = setInterval(() => void this.checkSmtp(), SMTP_CHECK_INTERVAL_MS);
    this.smtpTimer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.smtpTimer);
    // A stopped worker leaves at once; a crashed one when its key expires.
    await withTimeout(
      this.heartbeats.remove(this.instanceId),
      2_000,
      () => new Error('timeout'),
    ).catch(() => undefined);
  }

  /** Writes one heartbeat. A Redis failure is logged and the next beat tries again. */
  async beat(now: Date = new Date()): Promise<void> {
    if (this.stopped) {
      return;
    }
    const heartbeat: Heartbeat = {
      startedAt: PROCESS_STARTED_AT.toISOString(),
      at: now.toISOString(),
      version: API_VERSION,
      release: this.env.APP_RELEASE ?? null,
      queues: this.queues(),
      smtp: this.smtp,
    };
    try {
      await withTimeout(
        this.heartbeats.write(this.instanceId, heartbeat),
        HEARTBEAT_INTERVAL_MS / 2,
        () => new Error('Redis did not answer'),
      );
    } catch (error) {
      this.logger.warn(
        `Could not write the worker heartbeat: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** nodemailer `verify()` on the worker's transport, with a 10-second timeout. */
  async checkSmtp(): Promise<SmtpCheck> {
    const started = performance.now();
    let status: SmtpCheck['status'] = 'up';
    try {
      await withTimeout(
        this.mail.verify(),
        SMTP_CHECK_TIMEOUT_MS,
        () => new Error(`Timed out after ${SMTP_CHECK_TIMEOUT_MS} ms`),
      );
    } catch (error) {
      status = 'down';
      this.logger.warn(
        `SMTP check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.smtp = {
      status,
      latencyMs: Math.round(performance.now() - started),
      checkedAt: new Date().toISOString(),
    };
    return this.smtp;
  }

  /** The queues this worker consumes, from its processors. */
  private queues(): string[] {
    const names = new Set<string>();
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;
      if (instance instanceof WorkerHost) {
        try {
          names.add(instance.worker.name);
        } catch {
          // A processor whose worker is not initialised yet.
        }
      }
    }
    return [...names].sort();
  }
}

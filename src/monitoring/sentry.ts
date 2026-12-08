import * as Sentry from '@sentry/node';
import type { Job } from 'bullmq';
import type { MonitoringEnv } from '../config/env';
import { beforeSendError, scrubBreadcrumb, scrubEvent } from './scrub-event';
import { monitorSlug, scheduleIntervalMs } from './status-rules';

/** A monitor's settings, sent with its check-ins (the SDK does not export the type by name). */
export type MonitorConfig = NonNullable<Parameters<typeof Sentry.captureCheckIn>[1]>;

/** Which process reports: the `service` tag (one Sentry project for both, ADR 0015). */
export type MonitoringService = 'api' | 'worker';

/**
 * Default integrations that are never enabled: console breadcrumbs, release sessions, local
 * variables, and the error handlers of web frameworks, because the API reports from its one global
 * exception filter (ADR 0015).
 */
export const DROPPED_INTEGRATIONS: ReadonlySet<string> = new Set([
  'Console',
  'ProcessSession',
  'LocalVariables',
  'LocalVariablesAsync',
  'Express',
  'Fastify',
  'Hapi',
  'Hono',
  'Koa',
  'Nitro',
]);

/**
 * The Sentry options of the API and the worker (ADR 0015), or `null` without `SENTRY_DSN`. Nothing
 * is collected that could identify a person: no headers but two, no cookies, bodies, query strings,
 * user info, database parameters, queue payloads or local variables. Every event, transaction and
 * breadcrumb then passes the scrubber. (`dataCollection` is SDK 11's replacement for
 * `sendDefaultPii: false`.)
 */
export function sentryOptions(env: MonitoringEnv): Sentry.NodeOptions | null {
  if (env.SENTRY_DSN === undefined) {
    return null;
  }
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.APP_ENVIRONMENT,
    ...releaseOption(env),
    sampleRate: env.SENTRY_SAMPLE_RATE,
    // Tracing integrations load only when a rate above 0 is configured.
    ...(env.SENTRY_TRACES_SAMPLE_RATE > 0
      ? { tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE }
      : { defaultIntegrations: Sentry.getDefaultIntegrationsWithoutPerformance() }),
    // Transactions as whole events, so `beforeSendTransaction` scrubs them when tracing is on.
    traceLifecycle: 'static',
    includeLocalVariables: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['user-agent', 'x-request-id'] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    integrations: (integrations) =>
      integrations.filter((integration) => !DROPPED_INTEGRATIONS.has(integration.name)),
    beforeSend: beforeSendError,
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  };
}

function releaseOption(env: MonitoringEnv): { release?: string } {
  if (env.SENTRY_RELEASE !== undefined) {
    return { release: env.SENTRY_RELEASE };
  }
  return env.APP_RELEASE === undefined ? {} : { release: `erp-api@${env.APP_RELEASE}` };
}

/**
 * Starts the SDK when a DSN is configured; otherwise does nothing, so the app behaves as without
 * Sentry. `overrides` are for tests (an in-memory transport). Returns whether it started.
 */
export function initSentry(
  env: MonitoringEnv,
  overrides: Partial<Sentry.NodeOptions> = {},
): boolean {
  const options = sentryOptions(env);
  if (options === null) {
    return false;
  }
  Sentry.init({ ...options, ...overrides });
  return true;
}

/** Tags every event of this process with its service (`api` or `worker`). */
export function setMonitoringService(service: MonitoringService): void {
  Sentry.getGlobalScope().setTag('service', service);
}

export interface ServerErrorContext {
  readonly requestId: string;
  readonly method: string;
  /** The route pattern (`/api/v1/employees/:id`), never the raw URL. */
  readonly route: string | null;
  readonly companyId: string | null;
  readonly userId: string | null;
}

/** Reports an unexpected `5xx` of the API with its release, route, request ID and user `{ id }`. */
export function reportServerError(error: unknown, context: ServerErrorContext): void {
  if (!Sentry.isInitialized()) {
    return;
  }
  Sentry.withScope((scope) => {
    scope.setTag('requestId', context.requestId);
    if (context.route !== null) {
      scope.setTag('route', `${context.method} ${context.route}`);
      scope.setTransactionName(`${context.method} ${context.route}`);
    }
    if (context.companyId !== null) {
      scope.setTag('companyId', context.companyId);
    }
    scope.setUser(context.userId === null ? null : { id: context.userId });
    Sentry.captureException(error);
  });
}

/**
 * Reports a job that failed for good: tags `queue`, `job` and `attempts`, a fingerprint of queue,
 * job and error type, and no job data.
 */
export function reportJobFailure(job: Job, error: Error): void {
  if (!Sentry.isInitialized()) {
    return;
  }
  Sentry.withScope((scope) => {
    scope.setTags({ queue: job.queueName, job: job.name, attempts: String(job.attemptsMade) });
    scope.setFingerprint([job.queueName, job.name, error.name]);
    Sentry.captureException(error);
  });
}

/** Worker `error` events (a lost Redis connection) are reported at most this often per queue. */
export const WORKER_ERROR_INTERVAL_MS = 5 * 60_000;
const lastWorkerError = new Map<string, number>();

/** Reports a worker error, at most once per 5 minutes per queue, so an outage does not flood. */
export function reportWorkerError(queue: string, error: Error, now: number = Date.now()): boolean {
  if (!Sentry.isInitialized()) {
    return false;
  }
  const last = lastWorkerError.get(queue);
  if (last !== undefined && now - last < WORKER_ERROR_INTERVAL_MS) {
    return false;
  }
  lastWorkerError.set(queue, now);
  Sentry.withScope((scope) => {
    scope.setTags({ queue, source: 'worker-error' });
    scope.setFingerprint(['worker-error', queue, error.name]);
    Sentry.captureException(error);
  });
  return true;
}

/**
 * The monitor of a scheduler, upserted with every check-in: its crontab and timezone, a 5-minute
 * margin, a maximum runtime of 10 minutes for hourly and 15-minute jobs and 30 for daily ones, and
 * an alert after 1 missed or failed check-in for daily jobs, 2 for the others.
 */
export function monitorConfig(pattern: string, timezone: string): MonitorConfig {
  const daily = scheduleIntervalMs(pattern) >= 24 * 3600_000;
  return {
    schedule: { type: 'crontab', value: pattern },
    timezone,
    checkinMargin: 5,
    maxRuntime: daily ? 30 : 10,
    failureIssueThreshold: daily ? 1 : 2,
    recoveryThreshold: 1,
  };
}

/**
 * Starts a scheduled run's check-in (`in_progress`), upserting its monitor when the schedule is
 * known. Returns the check-in ID, or null without Sentry.
 */
export function checkInStarted(
  schedulerId: string,
  schedule: { readonly pattern: string; readonly timezone: string } | null,
): string | null {
  if (!Sentry.isInitialized()) {
    return null;
  }
  return Sentry.captureCheckIn(
    { monitorSlug: monitorSlug(schedulerId), status: 'in_progress' },
    schedule === null ? undefined : monitorConfig(schedule.pattern, schedule.timezone),
  );
}

/** Whether the SDK is running in this process. */
export function sentryEnabled(): boolean {
  return Sentry.isInitialized();
}

/** Ends a scheduled run's check-in (`ok` or `error`), with its duration in seconds. */
export function checkInFinished(
  schedulerId: string,
  checkInId: string | null,
  status: 'ok' | 'error',
  durationMs: number,
): void {
  if (!Sentry.isInitialized()) {
    return;
  }
  const monitor = monitorSlug(schedulerId);
  Sentry.captureCheckIn(
    checkInId === null
      ? { monitorSlug: monitor, status }
      : { monitorSlug: monitor, status, checkInId, duration: durationMs / 1000 },
  );
}

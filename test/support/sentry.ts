import * as Sentry from '@sentry/node';
import type { MonitoringEnv } from '../../src/config/env';
import { DROPPED_INTEGRATIONS, initSentry } from '../../src/monitoring/sentry';

/** A DSN that never receives anything: the in-memory transport keeps the envelopes. */
export const TEST_SENTRY_DSN = 'https://public@o1.ingest.de.sentry.io/2';

export interface EnvelopeItem {
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export interface CapturedSentry {
  /** Every serialized envelope body, exactly as it would leave the process. */
  readonly bodies: string[];
  /** The items of every envelope (events, check-ins). */
  readonly items: () => EnvelopeItem[];
  readonly events: () => Record<string, unknown>[];
  readonly checkIns: () => Record<string, unknown>[];
  readonly clear: () => void;
  readonly close: () => Promise<void>;
}

/**
 * Starts the real SDK with the app's options and an in-memory transport (OPS-04 tests). The
 * process-wide handlers for uncaught errors are left out, so a test runner error stays the
 * runner's.
 */
export function captureSentry(env: Partial<MonitoringEnv> = {}): CapturedSentry {
  const bodies: string[] = [];
  const settings: MonitoringEnv = {
    NODE_ENV: 'test',
    APP_ENVIRONMENT: 'test',
    APP_RELEASE: '0123456789ab',
    SENTRY_DSN: TEST_SENTRY_DSN,
    SENTRY_SAMPLE_RATE: 1,
    SENTRY_TRACES_SAMPLE_RATE: 0,
    ...env,
  };
  initSentry(settings, {
    transport: (options) =>
      Sentry.createTransport(options, async (request) => {
        bodies.push(
          typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body),
        );
        return { statusCode: 200 };
      }),
    integrations: (integrations) =>
      integrations.filter(
        (integration) =>
          !DROPPED_INTEGRATIONS.has(integration.name) &&
          !['OnUncaughtException', 'OnUnhandledRejection'].includes(integration.name),
      ),
  });
  const items = (): EnvelopeItem[] =>
    bodies.flatMap((body) => {
      const lines = body.split('\n').filter((line) => line.trim() !== '');
      const result: EnvelopeItem[] = [];
      for (let index = 1; index + 1 < lines.length; index += 2) {
        const header = JSON.parse(lines[index] ?? '{}') as { type?: string };
        result.push({
          type: header.type ?? 'unknown',
          payload: JSON.parse(lines[index + 1] ?? '{}') as Record<string, unknown>,
        });
      }
      return result;
    });
  return {
    bodies,
    items,
    events: () =>
      items()
        .filter((item) => item.type === 'event')
        .map((item) => item.payload),
    checkIns: () =>
      items()
        .filter((item) => item.type === 'check_in')
        .map((item) => item.payload),
    clear: () => {
      bodies.length = 0;
    },
    close: async () => {
      await Sentry.close(2_000);
    },
  };
}

/** Waits until the SDK has handed every queued envelope to the transport. */
export async function flushSentry(): Promise<void> {
  await Sentry.flush(2_000);
}

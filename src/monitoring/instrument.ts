/**
 * The first import of `main.ts` and `worker.ts` (OPS-04, ADR 0015): it starts Sentry before any
 * other module loads, so the SDK sees every module it instruments. Without `SENTRY_DSN` it does
 * nothing. An invalid environment is left to the entrypoint, which reports it and exits.
 */
import { readMonitoringEnv } from '../config/env';
import { initSentry } from './sentry';

const env = readMonitoringEnv();
if (env !== null) {
  initSentry(env);
}

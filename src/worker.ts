// Must stay the first import: Sentry starts before any other module loads (OPS-04).
import './monitoring/instrument';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { appEnvSchema } from './config/env';
import { loadEnvOrExit } from './config/load-env';
import { setMonitoringService } from './monitoring/sentry';
import { WorkerModule } from './worker.module';

/** Worker entrypoint: `pnpm dev:worker`, or `pnpm start:worker` after `pnpm build`. */
async function bootstrap(): Promise<void> {
  const env = loadEnvOrExit(appEnvSchema);
  setMonitoringService('worker');
  const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(env), {
    bufferLogs: true,
    abortOnError: false,
  });
  app.useLogger(app.get(Logger));
  // On SIGTERM/SIGINT the workers stop taking jobs, finish the active ones, then close.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  app.get(Logger).log('Worker started', 'Bootstrap');
}

void bootstrap();

// Must stay the first import: Sentry starts before any other module loads (OPS-04).
import './monitoring/instrument';
import { Logger } from 'nestjs-pino';
import { createApp } from './bootstrap/create-app';
import { appEnvSchema } from './config/env';
import { loadEnvOrExit } from './config/load-env';
import { setMonitoringService } from './monitoring/sentry';

/** API entrypoint: `pnpm dev`, or `pnpm start` after `pnpm build`. */
async function bootstrap(): Promise<void> {
  const env = loadEnvOrExit(appEnvSchema);
  setMonitoringService('api');
  const app = await createApp(env);
  // On SIGTERM/SIGINT Nest stops accepting requests, waits for in-flight ones, closes the
  // PostgreSQL pool and Redis, then exits.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);

  // Containers must listen on every interface. Locally, stay on loopback like the dev services.
  const host = env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1';
  await app.listen({ port: env.PORT, host });
  app.get(Logger).log(`API listening on http://${host}:${env.PORT}/api`, 'Bootstrap');
}

void bootstrap();

import type { ModuleMetadata } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { configureApp, createFastifyAdapter } from '../../src/bootstrap/create-app';
import type { AppEnv } from '../../src/config/env';
import { TEST_ENV } from './test-env';

export interface TestAppOptions {
  readonly env?: Partial<AppEnv>;
  /** Extra modules, such as the test-only probe module. */
  readonly imports?: NonNullable<ModuleMetadata['imports']>;
  /** Replace providers, for example readiness indicators. */
  readonly override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

/**
 * Boots the real API application (same modules, adapter and configuration as `main.ts`) without
 * listening on a port. Use `app.inject()` to send requests.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<NestFastifyApplication> {
  const env: AppEnv = { ...TEST_ENV, ...options.env };
  let builder = Test.createTestingModule({
    imports: [AppModule.forRoot(env), ...(options.imports ?? [])],
  });
  if (options.override) {
    builder = options.override(builder);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    createFastifyAdapter({ trustProxy: env.TRUST_PROXY }),
    {
      bufferLogs: true,
    },
  );
  configureApp(app, { apiDocs: env.API_DOCS_ENABLED });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

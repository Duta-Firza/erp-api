import { type DynamicModule, Global, Module } from '@nestjs/common';
import type { AppEnv } from './env';

/** Injection token for the validated {@link AppEnv}. Use `@Inject(APP_ENV) env: AppEnv`. */
export const APP_ENV = Symbol('APP_ENV');

/**
 * Provides the validated environment to every module. The entrypoints validate the environment
 * before Nest starts (failing fast with a readable message) and pass the result in here, so no
 * provider reads `process.env` directly.
 */
@Global()
@Module({})
export class ConfigModule {
  static forRoot(env: AppEnv): DynamicModule {
    return {
      module: ConfigModule,
      providers: [{ provide: APP_ENV, useValue: Object.freeze({ ...env }) }],
      exports: [APP_ENV],
    };
  }
}

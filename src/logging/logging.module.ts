import type { DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { httpLoggerOptions } from './logger.options';

/**
 * nestjs-pino with request context: logs written through Nest's `Logger` or `PinoLogger` during a
 * request automatically include its `requestId`.
 */
export function loggingModule(name: string): DynamicModule {
  return LoggerModule.forRootAsync({
    inject: [APP_ENV],
    useFactory: (env: AppEnv) => ({ pinoHttp: httpLoggerOptions(env, name) }),
  });
}
